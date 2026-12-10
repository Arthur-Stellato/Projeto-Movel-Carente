// Recuperação de senha com DUAS credenciais por pedido: código de 6 dígitos (exige
// e-mail, 3 tentativas) e link com token longo. Contrato novo da ADR de dispositivos.
const bcrypt = require('bcrypt');
const prisma = require('../../src/lib/prisma');
const authService = require('../../src/services/auth.service');
const { hashearToken, hashearCodigo } = require('../../src/lib/token');

const SENHA_NOVA = 'NovaSenha@123';
const GENERICO_CODIGO = 'Código inválido ou expirado';

function usuarioFake(overrides = {}) {
  return { id: 'usuario-1', email: 'joana@example.com', primeiroNome: 'Joana', ...overrides };
}

describe('solicitarRecuperacaoSenha — o que é gravado e enviado', () => {
  async function pedir(usuario = usuarioFake()) {
    prisma.usuario.findUnique.mockResolvedValue(usuario);
    prisma.tokenUsuario.count.mockResolvedValue(0);
    prisma.tokenUsuario.updateMany.mockResolvedValue({});
    prisma.tokenUsuario.create.mockResolvedValue({});
    prisma.eventoOutbox.create.mockResolvedValue({});
    const r = await authService.solicitarRecuperacaoSenha(usuario.email);
    return { r, data: prisma.tokenUsuario.create.mock.calls[0][0].data, email: prisma.eventoOutbox.create.mock.calls[0][0].data.payload };
  }

  test('no banco só HASHES: SHA-256 do token do link e HMAC do código — nada cru', async () => {
    const { r, data } = await pedir();

    expect(r.token).toMatch(/^[0-9a-f]{96}$/);
    expect(r.codigo).toMatch(/^\d{6}$/);
    expect(data.token).toBe(hashearToken(r.token));
    expect(data.codigoHash).toBe(hashearCodigo(r.codigo));
    expect(JSON.stringify(data)).not.toContain(r.token);
    expect(JSON.stringify(data)).not.toContain(r.codigo);
    expect(data).toMatchObject({ usuarioId: 'usuario-1', tipo: 'recuperacao_senha' });
  });

  test('expira em 30 minutos', async () => {
    const antes = Date.now();
    const { data } = await pedir();
    const minutos = (data.expiraEm.getTime() - antes) / 60000;
    expect(minutos).toBeGreaterThan(29.9);
    expect(minutos).toBeLessThan(30.1);
  });

  test('o e-mail leva o código E o link, e o token vai no fragmento (#), não na query (?)', async () => {
    const { r, email } = await pedir();

    expect(email.para).toBe('joana@example.com');
    expect(email.html).toContain(r.codigo);
    expect(email.html).toContain(`/redefinir-senha#token=${r.token}`);
    expect(email.html).not.toContain(`?token=${r.token}`);
  });

  test('nome do usuário é escapado no HTML do e-mail', async () => {
    const { email } = await pedir(usuarioFake({ primeiroNome: '<img src=x onerror=alert(1)>' }));

    expect(email.html).not.toContain('<img src=x');
    expect(email.html).toContain('&lt;img');
  });

  test('pedido novo invalida o anterior ainda aberto (vale só o mais recente)', async () => {
    await pedir();

    expect(prisma.tokenUsuario.updateMany).toHaveBeenCalledWith({
      where: { usuarioId: 'usuario-1', tipo: 'recuperacao_senha', usado: false },
      data: { usado: true },
    });
  });
});

describe('solicitarRecuperacaoSenha — tetos por conta (5/hora, 10/dia)', () => {
  function prepararComContagens(naHora, noDia) {
    prisma.usuario.findUnique.mockResolvedValue(usuarioFake());
    // ordem do Promise.all: 1ª contagem = última hora, 2ª = último dia
    prisma.tokenUsuario.count.mockResolvedValueOnce(naHora).mockResolvedValueOnce(noDia);
    prisma.tokenUsuario.updateMany.mockResolvedValue({});
    prisma.tokenUsuario.create.mockResolvedValue({});
    prisma.eventoOutbox.create.mockResolvedValue({});
  }

  test.each([
    ['5 na última hora', 5, 5],
    ['10 no último dia (menos de 5 na hora)', 2, 10],
  ])('%s: nada é gravado nem enviado, e retorna sem erro (resposta igual à de sucesso)', async (_nome, naHora, noDia) => {
    prepararComContagens(naHora, noDia);

    await expect(authService.solicitarRecuperacaoSenha('joana@example.com')).resolves.toBeUndefined();

    expect(prisma.tokenUsuario.create).not.toHaveBeenCalled();
    expect(prisma.tokenUsuario.updateMany).not.toHaveBeenCalled(); // não invalida o pedido válido que o dono já tem
    expect(prisma.eventoOutbox.create).not.toHaveBeenCalled();
  });

  test('4 na hora e 9 no dia ainda passam', async () => {
    prepararComContagens(4, 9);

    const r = await authService.solicitarRecuperacaoSenha('joana@example.com');

    expect(r.codigo).toBeDefined();
    expect(prisma.eventoOutbox.create).toHaveBeenCalled();
  });

  test('conta os pedidos da CONTA, só do tipo recuperacao_senha (verificação de e-mail não entra na conta)', async () => {
    prepararComContagens(0, 0);

    await authService.solicitarRecuperacaoSenha('joana@example.com');

    for (const [arg] of prisma.tokenUsuario.count.mock.calls) {
      expect(arg.where).toMatchObject({ usuarioId: 'usuario-1', tipo: 'recuperacao_senha' });
    }
  });

  test('e-mail inexistente: nem consulta contagem', async () => {
    prisma.usuario.findUnique.mockResolvedValue(null);

    await authService.solicitarRecuperacaoSenha('ninguem@example.com');

    expect(prisma.tokenUsuario.count).not.toHaveBeenCalled();
  });
});

describe('redefinirSenha pelo LINK (token longo)', () => {
  const TOKEN = 'ab'.repeat(48);
  const REGISTRO = (o = {}) => ({
    id: 'rt-1', usuarioId: 'usuario-1', tipo: 'recuperacao_senha', usado: false, tentativas: 0,
    expiraEm: new Date(Date.now() + 60000), ...o,
  });

  test('procura pelo HASH do token (nunca pelo valor cru)', async () => {
    prisma.tokenUsuario.findUnique.mockResolvedValue(null);

    await expect(authService.redefinirSenha({ token: TOKEN, novaSenha: SENHA_NOVA })).rejects.toMatchObject({ status: 401 });

    expect(prisma.tokenUsuario.findUnique).toHaveBeenCalledWith({ where: { token: hashearToken(TOKEN) } });
  });

  test('sucesso: consome o token (uso único), grava a senha como bcrypt e revoga as sessões', async () => {
    prisma.tokenUsuario.findUnique.mockResolvedValue(REGISTRO());
    prisma.tokenUsuario.updateMany.mockResolvedValue({ count: 1 });
    prisma.usuario.update.mockResolvedValue({});
    prisma.refreshToken.updateMany.mockResolvedValue({});

    await authService.redefinirSenha({ token: TOKEN, novaSenha: SENHA_NOVA });

    expect(prisma.tokenUsuario.updateMany).toHaveBeenCalledWith({ where: { id: 'rt-1', usado: false }, data: { usado: true } });
    const { data, where } = prisma.usuario.update.mock.calls[0][0];
    expect(where).toEqual({ id: 'usuario-1' });
    expect(await bcrypt.compare(SENHA_NOVA, data.senhaHash)).toBe(true);
    expect(data).toMatchObject({ tentativasLoginFalhas: 0, bloqueadoAte: null });
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({ where: { usuarioId: 'usuario-1', revogado: false }, data: { revogado: true } });
  });

  test('corrida: dois pedidos com o mesmo link — o que perde o consumo leva 401 e NÃO troca a senha', async () => {
    prisma.tokenUsuario.findUnique.mockResolvedValue(REGISTRO());
    prisma.tokenUsuario.updateMany.mockResolvedValue({ count: 0 }); // o outro pedido chegou primeiro

    await expect(authService.redefinirSenha({ token: TOKEN, novaSenha: SENHA_NOVA })).rejects.toMatchObject({ status: 401 });

    expect(prisma.usuario.update).not.toHaveBeenCalled();
  });

  test('link usado/expirado/de outro tipo: 401 sem trocar a senha', async () => {
    for (const registro of [REGISTRO({ usado: true }), REGISTRO({ expiraEm: new Date(Date.now() - 1) }), REGISTRO({ tipo: 'verificacao_email' })]) {
      prisma.tokenUsuario.findUnique.mockResolvedValue(registro);
      await expect(authService.redefinirSenha({ token: TOKEN, novaSenha: SENHA_NOVA })).rejects.toMatchObject({ status: 401 });
    }
    expect(prisma.usuario.update).not.toHaveBeenCalled();
    expect(prisma.tokenUsuario.updateMany).not.toHaveBeenCalled();
  });

  test('o link continua valendo depois que as 3 tentativas do CÓDIGO acabaram (quem queima o código não trava o dono)', async () => {
    prisma.tokenUsuario.findUnique.mockResolvedValue(REGISTRO({ tentativas: 3 }));
    prisma.tokenUsuario.updateMany.mockResolvedValue({ count: 1 });
    prisma.usuario.update.mockResolvedValue({});
    prisma.refreshToken.updateMany.mockResolvedValue({});

    await expect(authService.redefinirSenha({ token: TOKEN, novaSenha: SENHA_NOVA })).resolves.toBeUndefined();
  });
});

describe('redefinirSenha pelo CÓDIGO (e-mail + 6 dígitos, 3 tentativas)', () => {
  const CODIGO = '123456';
  const REGISTRO = (o = {}) => ({
    id: 'rt-1', usuarioId: 'usuario-1', tipo: 'recuperacao_senha', usado: false, tentativas: 0,
    codigoHash: hashearCodigo(CODIGO), expiraEm: new Date(Date.now() + 60000), ...o,
  });
  const redefinir = (extra = {}) => authService.redefinirSenha({ email: 'joana@example.com', codigo: CODIGO, novaSenha: SENHA_NOVA, ...extra });

  function preparar({ registro = REGISTRO(), usuario = usuarioFake() } = {}) {
    prisma.usuario.findUnique.mockResolvedValue(usuario);
    prisma.tokenUsuario.findFirst.mockResolvedValue(registro);
    prisma.tokenUsuario.updateMany.mockResolvedValue({ count: 1 });
    prisma.usuario.update.mockResolvedValue({});
    prisma.refreshToken.updateMany.mockResolvedValue({});
  }

  test('código certo: troca a senha, consome o pedido e revoga as sessões', async () => {
    preparar();

    await redefinir();

    expect(await bcrypt.compare(SENHA_NOVA, prisma.usuario.update.mock.calls[0][0].data.senhaHash)).toBe(true);
    expect(prisma.tokenUsuario.updateMany).toHaveBeenLastCalledWith({ where: { id: 'rt-1', usado: false }, data: { usado: true } });
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({ where: { usuarioId: 'usuario-1', revogado: false }, data: { revogado: true } });
  });

  test('a tentativa é gasta ANTES de comparar (update condicional atômico, teto de 3)', async () => {
    preparar();

    await redefinir();

    expect(prisma.tokenUsuario.updateMany.mock.calls[0][0]).toEqual({
      where: { id: 'rt-1', usado: false, tentativas: { lt: 3 } },
      data: { tentativas: { increment: 1 } },
    });
  });

  test('busca só o pedido ABERTO e COM código, da conta do e-mail (e-mail normalizado)', async () => {
    preparar();

    await redefinir({ email: '  Joana@Example.COM ' });

    expect(prisma.usuario.findUnique).toHaveBeenCalledWith({ where: { email: 'joana@example.com' } });
    expect(prisma.tokenUsuario.findFirst).toHaveBeenCalledWith({
      where: {
        usuarioId: 'usuario-1', tipo: 'recuperacao_senha', usado: false,
        expiraEm: { gt: expect.any(Date) }, codigoHash: { not: null },
      },
      orderBy: { criadoEm: 'desc' },
    });
  });

  test('código errado: 401 genérico, tentativa gasta, pedido NÃO consumido, senha intacta', async () => {
    preparar();

    await expect(redefinir({ codigo: '000000' })).rejects.toMatchObject({ message: GENERICO_CODIGO, status: 401 });

    expect(prisma.tokenUsuario.updateMany).toHaveBeenCalledTimes(1); // só o incremento
    expect(prisma.usuario.update).not.toHaveBeenCalled();
    expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
  });

  test('tentativas esgotadas: nem o código CERTO passa (update condicional devolve count 0)', async () => {
    preparar({ registro: REGISTRO({ tentativas: 3 }) });
    prisma.tokenUsuario.updateMany.mockResolvedValue({ count: 0 });

    await expect(redefinir()).rejects.toMatchObject({ message: GENERICO_CODIGO, status: 401 });

    expect(prisma.usuario.update).not.toHaveBeenCalled();
  });

  test('corrida no consumo: a que perde leva 401 e não troca a senha', async () => {
    preparar();
    prisma.tokenUsuario.updateMany
      .mockResolvedValueOnce({ count: 1 }) // tentativa
      .mockResolvedValueOnce({ count: 0 }); // consumo: outra requisição chegou primeiro

    await expect(redefinir()).rejects.toMatchObject({ status: 401 });

    expect(prisma.usuario.update).not.toHaveBeenCalled();
  });

  test.each([
    ['e-mail inexistente', () => prisma.usuario.findUnique.mockResolvedValue(null)],
    ['sem pedido aberto (usado, expirado ou sem código)', () => prisma.tokenUsuario.findFirst.mockResolvedValue(null)],
  ])('%s: mesma resposta genérica, sem gastar tentativa de ninguém', async (_nome, sabotar) => {
    preparar();
    sabotar();

    await expect(redefinir()).rejects.toMatchObject({ message: GENERICO_CODIGO, status: 401 });

    expect(prisma.tokenUsuario.updateMany).not.toHaveBeenCalled();
  });

  test('o código de um usuário NÃO abre o pedido de outro (a busca é sempre pelo usuarioId do e-mail informado)', async () => {
    preparar({ usuario: usuarioFake({ id: 'usuario-B', email: 'b@example.com' }) });
    prisma.tokenUsuario.findFirst.mockResolvedValue(null); // B não tem pedido aberto

    await expect(redefinir({ email: 'b@example.com' })).rejects.toMatchObject({ status: 401 });

    expect(prisma.tokenUsuario.findFirst.mock.calls[0][0].where.usuarioId).toBe('usuario-B');
  });
});
