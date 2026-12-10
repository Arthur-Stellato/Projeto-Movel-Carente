// Recuperação de senha pela API HTTP: pedido genérico (sem enumeração, sem vazar teto)
// e redefinição por link ou por código — inclusive o ciclo completo pedido → credencial
// que o e-mail leva → redefinição, pra garantir que o que é gravado bate com o que é conferido.
const request = require('supertest');
const app = require('../../src/app');
const prisma = require('../../src/lib/prisma');

const SENHA_NOVA = 'NovaSenha@123';
const USUARIO = { id: 'usuario-1', email: 'joana@example.com', primeiroNome: 'Joana' };

function prepararPedido({ usuario = USUARIO, naHora = 0, noDia = 0 } = {}) {
  prisma.usuario.findUnique.mockResolvedValue(usuario);
  prisma.tokenUsuario.count.mockResolvedValueOnce(naHora).mockResolvedValueOnce(noDia);
  prisma.tokenUsuario.updateMany.mockResolvedValue({ count: 1 });
  prisma.tokenUsuario.create.mockResolvedValue({});
  prisma.eventoOutbox.create.mockResolvedValue({});
}

describe('POST /auth/esqueci-senha — resposta indistinguível', () => {
  const pedir = () => request(app).post('/auth/esqueci-senha').send({ email: 'joana@example.com' });

  test('conta inexistente, conta existente e conta no teto: mesmo status e mesma mensagem', async () => {
    prisma.usuario.findUnique.mockResolvedValue(null);
    const inexistente = await pedir();

    prepararPedido();
    const existente = await pedir();

    prepararPedido({ naHora: 5, noDia: 5 });
    const noTeto = await pedir();

    expect([inexistente.status, existente.status, noTeto.status]).toEqual([200, 200, 200]);
    expect(existente.body.mensagem).toBe(inexistente.body.mensagem);
    expect(noTeto.body.mensagem).toBe(inexistente.body.mensagem);
  });

  test('no teto: nenhum e-mail sai', async () => {
    prepararPedido({ naHora: 5, noDia: 5 });

    await pedir();

    expect(prisma.eventoOutbox.create).not.toHaveBeenCalled();
  });
});

describe('POST /auth/redefinir-senha', () => {
  function prepararRedefinicao() {
    prisma.tokenUsuario.updateMany.mockResolvedValue({ count: 1 });
    prisma.usuario.update.mockResolvedValue({});
    prisma.refreshToken.updateMany.mockResolvedValue({});
  }

  test('ciclo completo pelo LINK: o token que o e-mail leva abre exatamente o registro gravado', async () => {
    prepararPedido();
    const pedido = await request(app).post('/auth/esqueci-senha').send({ email: USUARIO.email });
    const gravado = prisma.tokenUsuario.create.mock.calls[0][0].data;
    const html = prisma.eventoOutbox.create.mock.calls[0][0].data.payload.html;
    const tokenDoEmail = /#token=([0-9a-f]+)/.exec(html)[1];
    expect(tokenDoEmail).toBe(pedido.body.token);

    prisma.tokenUsuario.findUnique.mockImplementation(async ({ where }) =>
      where.token === gravado.token ? { id: 'rt-1', ...gravado, usado: false } : null);
    prepararRedefinicao();

    const ok = await request(app).post('/auth/redefinir-senha').send({ token: tokenDoEmail, novaSenha: SENHA_NOVA });
    const errado = await request(app).post('/auth/redefinir-senha').send({ token: 'f'.repeat(96), novaSenha: SENHA_NOVA });

    expect(ok.status).toBe(200);
    expect(errado.status).toBe(401);
  });

  test('ciclo completo pelo CÓDIGO: o código do e-mail confere com o HMAC gravado; errado leva 401', async () => {
    prepararPedido();
    await request(app).post('/auth/esqueci-senha').send({ email: USUARIO.email });
    const gravado = prisma.tokenUsuario.create.mock.calls[0][0].data;
    const codigoDoEmail = /letter-spacing: 4px[^>]*>\s*(\d{6})\s*</.exec(prisma.eventoOutbox.create.mock.calls[0][0].data.payload.html)[1];

    prisma.usuario.findUnique.mockResolvedValue(USUARIO);
    prisma.tokenUsuario.findFirst.mockResolvedValue({ id: 'rt-1', ...gravado, usado: false, tentativas: 0 });
    prepararRedefinicao();

    const errado = await request(app).post('/auth/redefinir-senha')
      .send({ email: USUARIO.email, codigo: codigoDoEmail === '000000' ? '111111' : '000000', novaSenha: SENHA_NOVA });
    const ok = await request(app).post('/auth/redefinir-senha')
      .send({ email: USUARIO.email, codigo: codigoDoEmail, novaSenha: SENHA_NOVA });

    expect(errado.status).toBe(401);
    expect(errado.body.erro).toBe('Código inválido ou expirado');
    expect(ok.status).toBe(200);
    expect(ok.body.mensagem).toMatch(/redefinida/i);
  });

  test('redefinir não abre sessão nenhuma: sem cookie, sem accessToken', async () => {
    prisma.tokenUsuario.findUnique.mockResolvedValue({
      id: 'rt-1', usuarioId: 'usuario-1', tipo: 'recuperacao_senha', usado: false, expiraEm: new Date(Date.now() + 60000),
    });
    prepararRedefinicao();

    const res = await request(app).post('/auth/redefinir-senha').send({ token: 'a'.repeat(96), novaSenha: SENHA_NOVA });

    expect(res.status).toBe(200);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(res.body.accessToken).toBeUndefined();
  });
});
