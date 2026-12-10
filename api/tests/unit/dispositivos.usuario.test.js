// ADR de dispositivos confiáveis — lista e revogação de dispositivos pelo dono.
const bcrypt = require('bcrypt');
const prisma = require('../../src/lib/prisma');
const usuarioService = require('../../src/services/usuario.service');

describe('listarDispositivos', () => {
  const linha = (overrides = {}) => ({
    id: 'd1', nome: 'Chrome em Windows', criadoEm: new Date(), confiavelEm: new Date(), ultimoAcessoEm: new Date(),
    refreshTokens: [], ...overrides,
  });

  test('só consulta aparelhos confiáveis e não revogados, da própria conta', async () => {
    prisma.dispositivo.findMany.mockResolvedValue([]);

    await usuarioService.listarDispositivos('u1');

    expect(prisma.dispositivo.findMany.mock.calls[0][0].where).toEqual({
      usuarioId: 'u1', confiavelEm: { not: null }, revogadoEm: null,
    });
  });

  test('marca "atual" pelo id do access token e "sessaoAtiva" pela existência de refresh token vivo', async () => {
    prisma.dispositivo.findMany.mockResolvedValue([
      linha({ id: 'd1', refreshTokens: [{ ipOrigem: '9.9.9.9' }] }),
      linha({ id: 'd2' }),
    ]);

    const lista = await usuarioService.listarDispositivos('u1', 'd1');

    expect(lista[0]).toMatchObject({ id: 'd1', atual: true, sessaoAtiva: true, ultimoIp: '9.9.9.9' });
    expect(lista[1]).toMatchObject({ id: 'd2', atual: false, sessaoAtiva: false, ultimoIp: null });
  });

  test('não vaza os refresh tokens crus nem o hash do identificador na resposta', async () => {
    prisma.dispositivo.findMany.mockResolvedValue([linha({ refreshTokens: [{ ipOrigem: '1.1.1.1' }] })]);

    const [d] = await usuarioService.listarDispositivos('u1');

    expect(d.refreshTokens).toBeUndefined();
    expect(d.identificadorHash).toBeUndefined();
    expect(prisma.dispositivo.findMany.mock.calls[0][0].select.identificadorHash).toBeUndefined();
  });
});

describe('revogarDispositivo', () => {
  test('dispositivo de OUTRA conta (ou inexistente) → 404, sem revogar nada (IDOR)', async () => {
    prisma.dispositivo.findFirst.mockResolvedValue(null);

    await expect(usuarioService.revogarDispositivo('u1', 'disp-de-outro'))
      .rejects.toMatchObject({ status: 404 });

    expect(prisma.dispositivo.findFirst).toHaveBeenCalledWith({ where: { id: 'disp-de-outro', usuarioId: 'u1' } });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
  });

  test('tira a confiança, revoga os refresh tokens DAQUELE aparelho e registra o evento', async () => {
    prisma.dispositivo.findFirst.mockResolvedValue({ id: 'd1', usuarioId: 'u1' });
    prisma.dispositivo.update.mockResolvedValue({});
    prisma.refreshToken.updateMany.mockResolvedValue({});
    prisma.eventoAcesso.create.mockResolvedValue({});

    await usuarioService.revogarDispositivo('u1', 'd1', { ipOrigem: '2.2.2.2', userAgent: 'x'.repeat(1000) });

    expect(prisma.dispositivo.update).toHaveBeenCalledWith({
      where: { id: 'd1' },
      data: { revogadoEm: expect.any(Date), confiavelEm: null },
    });
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { dispositivoId: 'd1', revogado: false },
      data: { revogado: true },
    });
    const { data } = prisma.eventoAcesso.create.mock.calls[0][0];
    expect(data).toMatchObject({ usuarioId: 'u1', dispositivoId: 'd1', tipo: 'dispositivo_revogado', ipOrigem: '2.2.2.2' });
    expect(data.userAgent).toHaveLength(255);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1); // tudo atômico
  });
});

describe('alterarSenha zera os tetos de código de dispositivo', () => {
  test('grava limiteCodigosZeradoEm junto com a nova senha', async () => {
    prisma.usuario.findUnique.mockResolvedValue({ id: 'u1', senhaHash: 'hash-antigo' });
    jest.spyOn(bcrypt, 'compare').mockResolvedValue(true);
    prisma.usuario.update.mockResolvedValue({});
    prisma.refreshToken.updateMany.mockResolvedValue({});

    await usuarioService.alterarSenha('u1', { senhaAtual: 'certa', novaSenha: 'SenhaForte@123' });

    expect(prisma.usuario.update.mock.calls[0][0].data.limiteCodigosZeradoEm).toBeInstanceOf(Date);
  });
});
