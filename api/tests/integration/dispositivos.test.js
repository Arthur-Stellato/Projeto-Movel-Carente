// ADR de dispositivos confiáveis — o que o cliente HTTP enxerga: cookie do aparelho,
// 403 DISPOSITIVO_NAO_CONFIRMADO, /auth/confirmar-dispositivo e a lista/revogação.
const request = require('supertest');
const bcrypt = require('bcrypt');
const app = require('../../src/app');
const prisma = require('../../src/lib/prisma');
const { gerarAccessToken, hashearCodigo } = require('../../src/lib/token');

const ID_APARELHO = 'c'.repeat(64);
const COOKIE_APARELHO = `dispositivoId=${ID_APARELHO}`;
const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';

const USUARIO_FAKE = {
  id: 'usuario-1', email: 'joana@example.com', senhaHash: 'hash-fake', primeiroNome: 'Joana', ultimoNome: 'Silva',
  tipo: 'usuario', ativo: true, emailVerificado: true, tentativasLoginFalhas: 0, bloqueadoAte: null, limiteCodigosZeradoEm: null,
};

function prepararLoginEmAparelhoNovo() {
  prisma.usuario.findUnique.mockResolvedValue(USUARIO_FAKE);
  prisma.usuario.update.mockResolvedValue({});
  prisma.dispositivo.findUnique.mockResolvedValue(null);
  prisma.dispositivo.upsert.mockResolvedValue({ id: 'disp-novo' });
  prisma.codigoDispositivo.count.mockResolvedValue(0);
  prisma.eventoOutbox.create.mockResolvedValue({});
  jest.spyOn(bcrypt, 'compare').mockResolvedValue(true);
}

const pegarCookie = (res, nome) => (res.headers['set-cookie'] || []).find((c) => c.startsWith(`${nome}=`));

describe('POST /auth/login em aparelho desconhecido', () => {
  test('403 DISPOSITIVO_NAO_CONFIRMADO, cookie do aparelho definido e NENHUM refreshToken/accessToken', async () => {
    prepararLoginEmAparelhoNovo();

    const res = await request(app).post('/auth/login').send({ email: 'joana@example.com', senha: '12345678' });

    expect(res.status).toBe(403);
    expect(res.body.codigo).toBe('DISPOSITIVO_NAO_CONFIRMADO');
    expect(res.body.accessToken).toBeUndefined();
    expect(pegarCookie(res, 'refreshToken')).toBeUndefined();

    const cookie = pegarCookie(res, 'dispositivoId');
    expect(cookie).toMatch(/^dispositivoId=[0-9a-f]{64};/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Path=\/auth/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    // ~1 ano (365 dias = 31536000 s)
    expect(cookie).toMatch(/Max-Age=31536000/i);
  });

  test('com o cookie do aparelho já presente, o MESMO identificador volta (não gera outro a cada tentativa)', async () => {
    prepararLoginEmAparelhoNovo();

    const res = await request(app).post('/auth/login').set('Cookie', COOKIE_APARELHO)
      .send({ email: 'joana@example.com', senha: '12345678' });

    expect(pegarCookie(res, 'dispositivoId')).toContain(`dispositivoId=${ID_APARELHO}`);
  });

  test('teto de códigos estourado → 429 com codigo LIMITE_CODIGOS_DISPOSITIVO', async () => {
    prepararLoginEmAparelhoNovo();
    prisma.codigoDispositivo.count.mockResolvedValue(5);

    const res = await request(app).post('/auth/login').send({ email: 'joana@example.com', senha: '12345678' });

    expect(res.status).toBe(429);
    expect(res.body.codigo).toBe('LIMITE_CODIGOS_DISPOSITIVO');
  });
});

describe('POST /auth/confirmar-dispositivo', () => {
  const corpo = { email: 'joana@example.com', codigo: '123456' };

  function prepararConfirmacao() {
    prisma.usuario.findUnique.mockResolvedValue(USUARIO_FAKE);
    prisma.dispositivo.findUnique.mockResolvedValue({ id: 'disp-1', nome: 'Chrome em Windows' });
    prisma.codigoDispositivo.findFirst.mockResolvedValue({
      id: 'cod-1', dispositivoId: 'disp-1', codigoHash: hashearCodigo('123456'), tentativas: 0,
    });
    prisma.codigoDispositivo.updateMany.mockResolvedValue({ count: 1 });
    prisma.dispositivo.update.mockResolvedValue({});
    prisma.eventoOutbox.create.mockResolvedValue({});
    prisma.refreshToken.create.mockResolvedValue({});
  }

  test('código certo: 200, accessToken no corpo, refreshToken SÓ no cookie httpOnly', async () => {
    prepararConfirmacao();

    const res = await request(app).post('/auth/confirmar-dispositivo').set('Cookie', COOKIE_APARELHO).send(corpo);

    expect(res.status).toBe(200);
    expect(res.body.accessToken).toEqual(expect.any(String));
    expect(res.body.refreshToken).toBeUndefined();
    expect(res.body.usuario.senhaHash).toBeUndefined();
    expect(pegarCookie(res, 'refreshToken')).toMatch(/HttpOnly/i);
  });

  test('código errado: 401 genérico e nenhum cookie de sessão', async () => {
    prepararConfirmacao();

    const res = await request(app).post('/auth/confirmar-dispositivo').set('Cookie', COOKIE_APARELHO)
      .send({ ...corpo, codigo: '000000' });

    expect(res.status).toBe(401);
    expect(res.body.erro).toBe('Código inválido ou expirado');
    expect(pegarCookie(res, 'refreshToken')).toBeUndefined();
  });

  test('sem o cookie do aparelho (ex: limpou entre o login e a confirmação): 401 genérico', async () => {
    prepararConfirmacao();

    const res = await request(app).post('/auth/confirmar-dispositivo').send(corpo);

    expect(res.status).toBe(401);
    expect(res.body.erro).toBe('Código inválido ou expirado');
  });

  test.each([
    ['código com 5 dígitos', { codigo: '12345' }],
    ['código com 7 dígitos', { codigo: '1234567' }],
    ['código com letras', { codigo: '12a456' }],
    ['código ausente', { codigo: undefined }],
    ['e-mail ausente', { email: undefined }],
  ])('validação Joi: %s → 400 (nem chega no service)', async (_nome, extra) => {
    const res = await request(app).post('/auth/confirmar-dispositivo').set('Cookie', COOKIE_APARELHO)
      .send({ ...corpo, ...extra });

    expect(res.status).toBe(400);
    expect(prisma.usuario.findUnique).not.toHaveBeenCalled();
  });
});

describe('POST /auth/confirmar-dispositivo — e-mail', () => {
  test('formato de e-mail não é validado na rota (igual ao login): e-mail estranho cai no 401 genérico', async () => {
    prisma.usuario.findUnique.mockResolvedValue(null);

    const res = await request(app).post('/auth/confirmar-dispositivo').set('Cookie', COOKIE_APARELHO)
      .send({ email: 'nao-e-email', codigo: '123456' });

    expect(res.status).toBe(401);
    expect(res.body.erro).toBe('Código inválido ou expirado');
  });
});

describe('logout não esquece o aparelho', () => {
  test('a resposta do logout NÃO limpa o cookie dispositivoId (só o refreshToken)', async () => {
    prisma.refreshToken.updateMany.mockResolvedValue({ count: 1 });

    const res = await request(app).post('/auth/logout').set('Cookie', `${COOKIE_APARELHO}; refreshToken=abc`);

    expect(res.status).toBe(204);
    expect(pegarCookie(res, 'refreshToken')).toBeDefined();
    expect(pegarCookie(res, 'dispositivoId')).toBeUndefined();
  });
});

describe('GET /usuarios/me/dispositivos', () => {
  test('sem token: 401', async () => {
    const res = await request(app).get('/usuarios/me/dispositivos');
    expect(res.status).toBe(401);
  });

  test('marca como "atual" o aparelho do claim did do access token', async () => {
    prisma.dispositivo.findMany.mockResolvedValue([
      { id: UUID_1, nome: 'Chrome em Windows', criadoEm: new Date(), confiavelEm: new Date(), ultimoAcessoEm: new Date(), refreshTokens: [{ ipOrigem: '1.1.1.1' }] },
      { id: UUID_2, nome: 'Safari em iOS', criadoEm: new Date(), confiavelEm: new Date(), ultimoAcessoEm: new Date(), refreshTokens: [] },
    ]);
    const token = gerarAccessToken({ id: 'usuario-1', tipo: 'usuario' }, UUID_1);

    const res = await request(app).get('/usuarios/me/dispositivos').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.dispositivos).toHaveLength(2);
    expect(res.body.dispositivos[0]).toMatchObject({ id: UUID_1, atual: true, sessaoAtiva: true, ultimoIp: '1.1.1.1' });
    expect(res.body.dispositivos[1]).toMatchObject({ id: UUID_2, atual: false, sessaoAtiva: false });
    expect(prisma.dispositivo.findMany.mock.calls[0][0].where.usuarioId).toBe('usuario-1'); // vem do token, nunca da query
  });
});

describe('DELETE /usuarios/me/dispositivos/:id', () => {
  const token = () => gerarAccessToken({ id: 'usuario-1', tipo: 'usuario' });

  test('sem token: 401', async () => {
    const res = await request(app).delete(`/usuarios/me/dispositivos/${UUID_1}`);
    expect(res.status).toBe(401);
  });

  test('id que não é UUID: 400 (não chega no Prisma)', async () => {
    const res = await request(app).delete('/usuarios/me/dispositivos/abc').set('Authorization', `Bearer ${token()}`);
    expect(res.status).toBe(400);
    expect(prisma.dispositivo.findFirst).not.toHaveBeenCalled();
  });

  test('aparelho de outra conta: 404 (mesma resposta de id inexistente)', async () => {
    prisma.dispositivo.findFirst.mockResolvedValue(null);

    const res = await request(app).delete(`/usuarios/me/dispositivos/${UUID_1}`).set('Authorization', `Bearer ${token()}`);

    expect(res.status).toBe(404);
    expect(prisma.dispositivo.findFirst).toHaveBeenCalledWith({ where: { id: UUID_1, usuarioId: 'usuario-1' } });
    expect(prisma.dispositivo.update).not.toHaveBeenCalled();
  });

  test('aparelho próprio: 204 e revoga os refresh tokens dele', async () => {
    prisma.dispositivo.findFirst.mockResolvedValue({ id: UUID_1, usuarioId: 'usuario-1' });
    prisma.dispositivo.update.mockResolvedValue({});
    prisma.refreshToken.updateMany.mockResolvedValue({});
    prisma.eventoAcesso.create.mockResolvedValue({});

    const res = await request(app).delete(`/usuarios/me/dispositivos/${UUID_1}`).set('Authorization', `Bearer ${token()}`);

    expect(res.status).toBe(204);
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { dispositivoId: UUID_1, revogado: false }, data: { revogado: true },
    });
  });
});
