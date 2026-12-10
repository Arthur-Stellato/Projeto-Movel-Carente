// ADR de dispositivos confiáveis — fluxo de login em aparelho novo, confirmação por
// código e refresh token ligado ao aparelho. (Login em aparelho já confiável fica
// em auth.service.test.js.)
const bcrypt = require('bcrypt');
const prisma = require('../../src/lib/prisma');
const authService = require('../../src/services/auth.service');
const { hashearCodigo, hashearToken, verificarAccessToken } = require('../../src/lib/token');

const ID_APARELHO = 'b'.repeat(64);
const HASH_APARELHO = hashearToken(ID_APARELHO);

function usuarioFake(overrides = {}) {
  return {
    id: 'usuario-1',
    email: 'joana@example.com',
    senhaHash: 'hash-fake',
    primeiroNome: 'Joana',
    ultimoNome: 'Silva',
    tipo: 'usuario',
    ativo: true,
    emailVerificado: true,
    tentativasLoginFalhas: 0,
    bloqueadoAte: null,
    limiteCodigosZeradoEm: null,
    ...overrides,
  };
}

// Prepara o caminho "senha certa, aparelho desconhecido" até o ponto de gerar código.
function prepararLoginEmAparelhoNovo({ dispositivo = null, naHora = 0, noDia = 0, usuario = usuarioFake() } = {}) {
  prisma.usuario.findUnique.mockResolvedValue(usuario);
  prisma.usuario.update.mockResolvedValue({});
  jest.spyOn(bcrypt, 'compare').mockResolvedValue(true);
  prisma.dispositivo.findUnique.mockResolvedValue(dispositivo);
  // 1ª chamada = contagem da última hora, 2ª = do último dia (ordem do Promise.all)
  prisma.codigoDispositivo.count.mockResolvedValueOnce(naHora).mockResolvedValueOnce(noDia);
  prisma.dispositivo.upsert.mockResolvedValue({ id: 'disp-novo', usuarioId: usuario.id });
  prisma.eventoOutbox.create.mockResolvedValue({});
}

describe('login em aparelho desconhecido', () => {
  test('sem cookie: NÃO devolve token nenhum, gera identificador novo e manda código por e-mail (outbox)', async () => {
    prepararLoginEmAparelhoNovo();

    const r = await authService.login({
      email: 'joana@example.com', senha: '12345678', userAgent: 'Mozilla/5.0 Chrome/120 Windows', ipOrigem: '1.2.3.4',
    });

    expect(r.dispositivoPendente).toBe(true);
    expect(r.accessToken).toBeUndefined();
    expect(r.refreshToken).toBeUndefined();
    expect(r.identificadorDispositivo).toMatch(/^[0-9a-f]{64}$/);
    expect(prisma.refreshToken.create).not.toHaveBeenCalled();

    // o banco guarda só o HASH do identificador, nunca o valor do cookie
    const { create } = prisma.dispositivo.upsert.mock.calls[0][0];
    expect(create.identificadorHash).toBe(hashearToken(r.identificadorDispositivo));
    expect(create.identificadorHash).not.toBe(r.identificadorDispositivo);
    expect(create.nome).toBe('Chrome em Windows');

    const evento = prisma.eventoOutbox.create.mock.calls[0][0].data;
    expect(evento.tipo).toBe('email');
    expect(evento.payload.para).toBe('joana@example.com');
    expect(evento.payload.html).toContain(r.codigoConfirmacao); // EXPOR_TOKENS_DEV=true nos testes
  });

  test('o código vai pro banco como HMAC (não em texto puro) e expira em 15 min', async () => {
    prepararLoginEmAparelhoNovo({ dispositivo: { id: 'disp-novo', confiavelEm: null, revogadoEm: null } });
    const antes = Date.now();

    const r = await authService.login({ email: 'joana@example.com', senha: '12345678', identificadorDispositivo: ID_APARELHO });

    const { data } = prisma.codigoDispositivo.create.mock.calls[0][0];
    expect(data.codigoHash).toBe(hashearCodigo(r.codigoConfirmacao));
    expect(data.codigoHash).not.toContain(r.codigoConfirmacao);
    const minutos = (data.expiraEm.getTime() - antes) / 60000;
    expect(minutos).toBeGreaterThan(14.9);
    expect(minutos).toBeLessThan(15.1);
  });

  test('invalida o código anterior ainda não usado do mesmo aparelho (vale só o mais recente)', async () => {
    prepararLoginEmAparelhoNovo();

    await authService.login({ email: 'joana@example.com', senha: '12345678', identificadorDispositivo: ID_APARELHO });

    expect(prisma.codigoDispositivo.updateMany).toHaveBeenCalledWith({
      where: { dispositivoId: 'disp-novo', usadoEm: null },
      data: { usadoEm: expect.any(Date) },
    });
  });

  test('cookie adulterado (fora do formato 64 hex) é ignorado: nasce identificador novo', async () => {
    prepararLoginEmAparelhoNovo();

    const r = await authService.login({ email: 'joana@example.com', senha: '12345678', identificadorDispositivo: 'lixo; DROP TABLE' });

    expect(r.identificadorDispositivo).toMatch(/^[0-9a-f]{64}$/);
    expect(r.identificadorDispositivo).not.toBe('lixo; DROP TABLE');
  });

  test('aparelho REVOGADO pelo dono volta a exigir código (mesmo com cookie válido)', async () => {
    prepararLoginEmAparelhoNovo({
      dispositivo: { id: 'disp-1', confiavelEm: null, revogadoEm: new Date() },
    });

    const r = await authService.login({ email: 'joana@example.com', senha: '12345678', identificadorDispositivo: ID_APARELHO });

    expect(r.dispositivoPendente).toBe(true);
    expect(r.accessToken).toBeUndefined();
  });

  test('NÃO manda código com senha errada (código só existe depois de provar a senha)', async () => {
    prisma.usuario.findUnique.mockResolvedValue(usuarioFake());
    prisma.usuario.update.mockResolvedValue({});
    jest.spyOn(bcrypt, 'compare').mockResolvedValue(false);

    await expect(authService.login({ email: 'joana@example.com', senha: 'errada123', identificadorDispositivo: ID_APARELHO }))
      .rejects.toMatchObject({ status: 401 });

    expect(prisma.codigoDispositivo.create).not.toHaveBeenCalled();
    expect(prisma.eventoOutbox.create).not.toHaveBeenCalled();
    // mas a tentativa falha entra no log de acesso (o dono vê quem tentou)
    expect(prisma.eventoAcesso.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ usuarioId: 'usuario-1', tipo: 'login_falho' }),
    });
  });

  test('falha ao gravar o evento de acesso NÃO derruba o login', async () => {
    prisma.usuario.findUnique.mockResolvedValue(usuarioFake());
    prisma.usuario.update.mockResolvedValue({});
    prisma.dispositivo.findUnique.mockResolvedValue({ id: 'disp-1', confiavelEm: new Date(), revogadoEm: null });
    prisma.dispositivo.update.mockResolvedValue({});
    prisma.refreshToken.create.mockResolvedValue({});
    prisma.eventoAcesso.create.mockRejectedValue(new Error('banco fora'));
    jest.spyOn(bcrypt, 'compare').mockResolvedValue(true);

    const r = await authService.login({ email: 'joana@example.com', senha: '12345678', identificadorDispositivo: ID_APARELHO });

    expect(r.accessToken).toBeDefined();
  });

  test('aparelho confiável: access token carrega o claim did e o refresh token fica ligado ao aparelho', async () => {
    prisma.usuario.findUnique.mockResolvedValue(usuarioFake());
    prisma.usuario.update.mockResolvedValue({});
    prisma.dispositivo.findUnique.mockResolvedValue({ id: 'disp-1', confiavelEm: new Date(), revogadoEm: null });
    prisma.dispositivo.update.mockResolvedValue({});
    prisma.refreshToken.create.mockResolvedValue({});
    jest.spyOn(bcrypt, 'compare').mockResolvedValue(true);

    const r = await authService.login({ email: 'joana@example.com', senha: '12345678', identificadorDispositivo: ID_APARELHO });

    expect(verificarAccessToken(r.accessToken).dispositivoId).toBe('disp-1');
    expect(prisma.refreshToken.create.mock.calls[0][0].data.dispositivoId).toBe('disp-1');
    expect(prisma.dispositivo.findUnique).toHaveBeenCalledWith({
      where: { usuarioId_identificadorHash: { usuarioId: 'usuario-1', identificadorHash: HASH_APARELHO } },
    });
  });

  test('User-Agent gigante é cortado em 255 (coluna VarChar(255)) em vez de estourar 500', async () => {
    prisma.usuario.findUnique.mockResolvedValue(usuarioFake());
    prisma.usuario.update.mockResolvedValue({});
    prisma.dispositivo.findUnique.mockResolvedValue({ id: 'disp-1', confiavelEm: new Date(), revogadoEm: null });
    prisma.dispositivo.update.mockResolvedValue({});
    prisma.refreshToken.create.mockResolvedValue({});
    jest.spyOn(bcrypt, 'compare').mockResolvedValue(true);

    await authService.login({ email: 'joana@example.com', senha: '12345678', identificadorDispositivo: ID_APARELHO, userAgent: 'x'.repeat(5000) });

    expect(prisma.refreshToken.create.mock.calls[0][0].data.userAgent).toHaveLength(255);
  });

  test('e-mail do código escapa HTML vindo do cliente (User-Agent e IP)', async () => {
    prepararLoginEmAparelhoNovo();

    await authService.login({
      email: 'joana@example.com', senha: '12345678',
      userAgent: '<script>alert(1)</script>', ipOrigem: '"><img src=x>',
    });

    const { html } = prisma.eventoOutbox.create.mock.calls[0][0].data.payload;
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x>');
  });
});

describe('tetos de código por conta (5/hora, 10/dia)', () => {
  test('5 códigos na última hora → 429 LIMITE_CODIGOS_DISPOSITIVO, sem criar código nem mandar e-mail', async () => {
    prepararLoginEmAparelhoNovo({ naHora: 5, noDia: 5 });

    await expect(authService.login({ email: 'joana@example.com', senha: '12345678', identificadorDispositivo: ID_APARELHO }))
      .rejects.toMatchObject({ status: 429, codigo: 'LIMITE_CODIGOS_DISPOSITIVO' });

    expect(prisma.codigoDispositivo.create).not.toHaveBeenCalled();
    expect(prisma.eventoOutbox.create).not.toHaveBeenCalled();
  });

  test('10 códigos no último dia → 429 mesmo com menos de 5 na hora', async () => {
    prepararLoginEmAparelhoNovo({ naHora: 2, noDia: 10 });

    await expect(authService.login({ email: 'joana@example.com', senha: '12345678' }))
      .rejects.toMatchObject({ status: 429, codigo: 'LIMITE_CODIGOS_DISPOSITIVO' });
  });

  test('4 na hora e 9 no dia ainda passam', async () => {
    prepararLoginEmAparelhoNovo({ naHora: 4, noDia: 9 });

    const r = await authService.login({ email: 'joana@example.com', senha: '12345678' });

    expect(r.dispositivoPendente).toBe(true);
  });

  test('conta os códigos da CONTA toda (usuarioId), não do aparelho — limpar cookie não zera o teto', async () => {
    prepararLoginEmAparelhoNovo();

    await authService.login({ email: 'joana@example.com', senha: '12345678' });

    for (const [arg] of prisma.codigoDispositivo.count.mock.calls) {
      expect(arg.where.usuarioId).toBe('usuario-1');
      expect(arg.where.dispositivoId).toBeUndefined();
    }
  });

  test('trocar a senha zera a contagem: janela começa em limiteCodigosZeradoEm quando é mais recente', async () => {
    const zeradoEm = new Date(Date.now() - 5 * 60 * 1000); // 5 min atrás
    prepararLoginEmAparelhoNovo({ usuario: usuarioFake({ limiteCodigosZeradoEm: zeradoEm }) });

    await authService.login({ email: 'joana@example.com', senha: '12345678' });

    const [hora, dia] = prisma.codigoDispositivo.count.mock.calls.map(([a]) => a.where.criadoEm.gt);
    expect(hora.getTime()).toBe(zeradoEm.getTime());
    expect(dia.getTime()).toBe(zeradoEm.getTime());
  });

  test('limiteCodigosZeradoEm antigo (fora da janela) não encurta nada: vale a janela normal', async () => {
    const zeradoEm = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    prepararLoginEmAparelhoNovo({ usuario: usuarioFake({ limiteCodigosZeradoEm: zeradoEm }) });
    const antes = Date.now();

    await authService.login({ email: 'joana@example.com', senha: '12345678' });

    const [hora] = prisma.codigoDispositivo.count.mock.calls.map(([a]) => a.where.criadoEm.gt);
    expect(Math.abs(antes - 60 * 60 * 1000 - hora.getTime())).toBeLessThan(2000);
  });
});

describe('confirmarDispositivo', () => {
  const CODIGO = '123456';
  const DISPOSITIVO = { id: 'disp-1', usuarioId: 'usuario-1', nome: 'Chrome em Windows', confiavelEm: null, revogadoEm: null };

  function registroCodigo(overrides = {}) {
    return { id: 'cod-1', dispositivoId: 'disp-1', codigoHash: hashearCodigo(CODIGO), tentativas: 0, usadoEm: null, ...overrides };
  }

  function prepararConfirmacao({ registro = registroCodigo(), usuario = usuarioFake(), dispositivo = DISPOSITIVO } = {}) {
    prisma.usuario.findUnique.mockResolvedValue(usuario);
    prisma.dispositivo.findUnique.mockResolvedValue(dispositivo);
    prisma.codigoDispositivo.findFirst.mockResolvedValue(registro);
    prisma.codigoDispositivo.updateMany.mockResolvedValue({ count: 1 });
    prisma.dispositivo.update.mockResolvedValue({});
    prisma.eventoOutbox.create.mockResolvedValue({});
    prisma.refreshToken.create.mockResolvedValue({});
  }

  const confirmar = (extra = {}) =>
    authService.confirmarDispositivo({
      email: 'joana@example.com', codigo: CODIGO, identificadorDispositivo: ID_APARELHO,
      userAgent: 'Chrome/120 Windows', ipOrigem: '1.2.3.4', ...extra,
    });

  test('código certo: aparelho vira confiável, evento login_ok, e-mail de aviso, e devolve os tokens', async () => {
    prepararConfirmacao();

    const r = await confirmar();

    expect(r.accessToken).toEqual(expect.any(String));
    expect(r.refreshToken).toEqual(expect.any(String));
    expect(r.usuario.senhaHash).toBeUndefined();
    expect(verificarAccessToken(r.accessToken).dispositivoId).toBe('disp-1');

    expect(prisma.dispositivo.update).toHaveBeenCalledWith({
      where: { id: 'disp-1' },
      data: { confiavelEm: expect.any(Date), revogadoEm: null, ultimoAcessoEm: expect.any(Date) },
    });
    expect(prisma.eventoAcesso.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ tipo: 'login_ok', dispositivoId: 'disp-1' }),
    });
    expect(prisma.eventoOutbox.create.mock.calls[0][0].data.payload.assunto).toMatch(/dispositivo confirmado/i);
    expect(prisma.refreshToken.create.mock.calls[0][0].data.dispositivoId).toBe('disp-1');
  });

  test('o código é consumido (uso único) com update condicional em usadoEm: null', async () => {
    prepararConfirmacao();

    await confirmar();

    expect(prisma.codigoDispositivo.updateMany).toHaveBeenCalledWith({
      where: { id: 'cod-1', usadoEm: null },
      data: { usadoEm: expect.any(Date) },
    });
  });

  test('a tentativa é consumida ANTES de comparar o código (incremento atômico com teto de 3)', async () => {
    prepararConfirmacao();

    await confirmar();

    expect(prisma.codigoDispositivo.updateMany.mock.calls[0][0]).toEqual({
      where: { id: 'cod-1', usadoEm: null, tentativas: { lt: 3 } },
      data: { tentativas: { increment: 1 } },
    });
  });

  test('código errado: 401 genérico, tentativa gasta, aparelho NÃO vira confiável, sem tokens', async () => {
    prepararConfirmacao();

    await expect(confirmar({ codigo: '000000' }))
      .rejects.toMatchObject({ message: 'Código inválido ou expirado', status: 401 });

    expect(prisma.codigoDispositivo.updateMany).toHaveBeenCalledTimes(1); // só o incremento, sem consumo
    expect(prisma.dispositivo.update).not.toHaveBeenCalled();
    expect(prisma.refreshToken.create).not.toHaveBeenCalled();
  });

  test('3 tentativas já gastas: nem o código CERTO passa (updateMany condicional devolve count 0)', async () => {
    prepararConfirmacao({ registro: registroCodigo({ tentativas: 3 }) });
    prisma.codigoDispositivo.updateMany.mockResolvedValue({ count: 0 });

    await expect(confirmar({ codigo: CODIGO })).rejects.toMatchObject({ status: 401 });

    expect(prisma.dispositivo.update).not.toHaveBeenCalled();
  });

  test('código expirado/usado (findFirst não acha nada): mesma resposta genérica, sem gastar tentativa', async () => {
    prepararConfirmacao();
    prisma.codigoDispositivo.findFirst.mockResolvedValue(null);

    await expect(confirmar()).rejects.toMatchObject({ message: 'Código inválido ou expirado', status: 401 });

    expect(prisma.codigoDispositivo.updateMany).not.toHaveBeenCalled();
    expect(prisma.codigoDispositivo.findFirst.mock.calls[0][0].where).toMatchObject({
      dispositivoId: 'disp-1', usadoEm: null, expiraEm: { gt: expect.any(Date) },
    });
  });

  test('corrida: duas confirmações simultâneas com o código certo — a que perde o consumo leva 401', async () => {
    prepararConfirmacao();
    prisma.codigoDispositivo.updateMany
      .mockResolvedValueOnce({ count: 1 }) // incremento de tentativa
      .mockResolvedValueOnce({ count: 0 }); // consumo: outra requisição chegou primeiro

    await expect(confirmar()).rejects.toMatchObject({ status: 401 });

    expect(prisma.refreshToken.create).not.toHaveBeenCalled();
  });

  test.each([
    ['sem cookie de aparelho', { identificadorDispositivo: undefined }],
    ['cookie fora do formato', { identificadorDispositivo: 'curto' }],
  ])('%s: 401 genérico sem nem consultar o banco', async (_nome, extra) => {
    await expect(confirmar(extra)).rejects.toMatchObject({ message: 'Código inválido ou expirado', status: 401 });

    expect(prisma.usuario.findUnique).not.toHaveBeenCalled();
  });

  test.each([
    ['e-mail inexistente', { usuario: null }],
    ['conta desativada', { usuario: usuarioFake({ ativo: false }) }],
    ['aparelho sem registro (cookie nunca passou por login)', { dispositivo: null }],
  ])('%s: mesma mensagem genérica (não vaza qual caso foi)', async (_nome, opcoes) => {
    prepararConfirmacao();
    if ('usuario' in opcoes) prisma.usuario.findUnique.mockResolvedValue(opcoes.usuario);
    if ('dispositivo' in opcoes) prisma.dispositivo.findUnique.mockResolvedValue(opcoes.dispositivo);

    await expect(confirmar()).rejects.toMatchObject({ message: 'Código inválido ou expirado', status: 401 });
  });

  test('aparelho que o dono revogou e que prova o código de novo é aceito (revogadoEm volta a null)', async () => {
    prepararConfirmacao({ dispositivo: { ...DISPOSITIVO, revogadoEm: new Date() } });

    const r = await confirmar();

    expect(r.accessToken).toBeDefined();
    expect(prisma.dispositivo.update.mock.calls[0][0].data.revogadoEm).toBeNull();
  });

  test('e-mail é normalizado antes da consulta', async () => {
    prepararConfirmacao();

    await confirmar({ email: '  Joana@Example.COM ' });

    expect(prisma.usuario.findUnique).toHaveBeenCalledWith({ where: { email: 'joana@example.com' } });
  });
});

describe('renovarAccessToken e o vínculo com o aparelho', () => {
  const REGISTRO = {
    id: 'rt-1', usuarioId: 'usuario-1', token: 'tok', revogado: false,
    expiraEm: new Date(Date.now() + 86400000), dispositivoId: 'disp-1',
  };

  test('rotação mantém o dispositivoId no token novo e no claim did do access token', async () => {
    prisma.refreshToken.findUnique.mockResolvedValue(REGISTRO);
    prisma.usuario.findUnique.mockResolvedValue(usuarioFake());
    prisma.refreshToken.update.mockResolvedValue({});
    prisma.refreshToken.create.mockResolvedValue({});

    const r = await authService.renovarAccessToken('tok', 'ua', '1.1.1.1');

    expect(prisma.refreshToken.create.mock.calls[0][0].data.dispositivoId).toBe('disp-1');
    expect(verificarAccessToken(r.accessToken).dispositivoId).toBe('disp-1');
  });

  test('token de aparelho REVOGADO pelo dono: 401, mas NÃO revoga as sessões dos outros aparelhos do dono', async () => {
    prisma.refreshToken.findUnique.mockResolvedValue({ ...REGISTRO, revogado: true });
    prisma.dispositivo.findUnique.mockResolvedValue({ id: 'disp-1', revogadoEm: new Date() });

    await expect(authService.renovarAccessToken('tok')).rejects.toMatchObject({ status: 401 });

    expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
  });

  test('reuso de token revogado de aparelho NÃO revogado continua derrubando todas as sessões (detecção de roubo)', async () => {
    prisma.refreshToken.findUnique.mockResolvedValue({ ...REGISTRO, revogado: true });
    prisma.dispositivo.findUnique.mockResolvedValue({ id: 'disp-1', revogadoEm: null });
    prisma.refreshToken.updateMany.mockResolvedValue({});

    await expect(authService.renovarAccessToken('tok')).rejects.toMatchObject({ status: 401 });

    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { usuarioId: 'usuario-1', revogado: false },
      data: { revogado: true },
    });
  });
});

describe('redefinirSenha zera os tetos de código', () => {
  test('o update do usuário grava limiteCodigosZeradoEm', async () => {
    prisma.tokenUsuario.findUnique.mockResolvedValue({
      id: 't1', usuarioId: 'usuario-1', tipo: 'recuperacao_senha', usado: false, expiraEm: new Date(Date.now() + 60000),
    });
    prisma.usuario.update.mockResolvedValue({});
    prisma.tokenUsuario.updateMany.mockResolvedValue({ count: 1 });
    prisma.refreshToken.updateMany.mockResolvedValue({});

    await authService.redefinirSenha({ token: 'a'.repeat(96), novaSenha: 'NovaSenha@123' });

    expect(prisma.usuario.update.mock.calls[0][0].data.limiteCodigosZeradoEm).toBeInstanceOf(Date);
  });
});
