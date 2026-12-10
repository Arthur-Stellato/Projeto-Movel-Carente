const prisma = require('../../src/lib/prisma');
const { nomeDoDispositivo, registrarEventoAcesso, limparEventosAcessoAntigos } = require('../../src/lib/eventosAcesso');
const { escaparHtml } = require('../../src/lib/sanitizar');
const { hashearCodigo, codigosIguais } = require('../../src/lib/token');

describe('nomeDoDispositivo', () => {
  test.each([
    ['Mozilla/5.0 (Windows NT 10.0) AppleWebKit Chrome/120 Safari/537', 'Chrome em Windows'],
    ['Mozilla/5.0 (Windows NT 10.0) Chrome/120 Safari/537 Edg/120', 'Edge em Windows'], // Edge também diz "Chrome"
    ['Mozilla/5.0 (Windows NT 10.0) Chrome/120 Safari/537 OPR/105', 'Opera em Windows'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:120) Gecko Firefox/120', 'Firefox em Linux'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17 like Mac OS X) Safari/605', 'Safari em iOS'], // iOS "contém" Mac OS X
    ['Mozilla/5.0 (Linux; Android 14) Chrome/120 Mobile Safari/537', 'Chrome em Android'], // Android "contém" Linux
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Safari/605', 'Safari em macOS'],
    ['curl/8.0', 'Navegador em sistema desconhecido'],
  ])('%s → %s', (ua, esperado) => {
    expect(nomeDoDispositivo(ua)).toBe(esperado);
  });

  test('user-agent ausente não quebra', () => {
    expect(nomeDoDispositivo()).toBe('Navegador em sistema desconhecido');
    expect(nomeDoDispositivo(undefined)).toBe('Navegador em sistema desconhecido');
  });
});

describe('registrarEventoAcesso', () => {
  test('corta o user-agent em 255 caracteres', async () => {
    prisma.eventoAcesso.create.mockResolvedValue({});

    await registrarEventoAcesso({ usuarioId: 'u1', tipo: 'login_ok', ipOrigem: '1.1.1.1', userAgent: 'a'.repeat(900) });

    expect(prisma.eventoAcesso.create.mock.calls[0][0].data.userAgent).toHaveLength(255);
  });

  test('erro do banco é engolido (log de segurança nunca derruba o login)', async () => {
    prisma.eventoAcesso.create.mockRejectedValue(new Error('banco fora'));

    await expect(registrarEventoAcesso({ usuarioId: 'u1', tipo: 'login_ok' })).resolves.toBeUndefined();
  });
});

describe('limparEventosAcessoAntigos', () => {
  test('apaga só eventos com mais de 6 meses e devolve quantos removeu', async () => {
    prisma.eventoAcesso.deleteMany.mockResolvedValue({ count: 7 });
    const antes = new Date();

    const removidos = await limparEventosAcessoAntigos();

    expect(removidos).toBe(7);
    const { lt } = prisma.eventoAcesso.deleteMany.mock.calls[0][0].where.criadoEm;
    const mesesAtras = (antes.getFullYear() - lt.getFullYear()) * 12 + (antes.getMonth() - lt.getMonth());
    expect(mesesAtras).toBe(6);
  });
});

describe('escaparHtml', () => {
  test('escapa os caracteres que abrem tag/atributo', () => {
    expect(escaparHtml(`<img src="x" onerror='a&b'>`)).toBe('&lt;img src=&quot;x&quot; onerror=&#39;a&amp;b&#39;&gt;');
  });

  test('null/undefined viram string vazia e número vira texto', () => {
    expect(escaparHtml(null)).toBe('');
    expect(escaparHtml(undefined)).toBe('');
    expect(escaparHtml(42)).toBe('42');
  });
});

describe('hashearCodigo / codigosIguais', () => {
  test('é determinístico, NÃO é SHA-256 puro (depende do segredo) e distingue códigos', () => {
    const crypto = require('crypto');
    expect(hashearCodigo('123456')).toBe(hashearCodigo('123456'));
    expect(hashearCodigo('123456')).not.toBe(hashearCodigo('123457'));
    expect(hashearCodigo('123456')).not.toBe(crypto.createHash('sha256').update('123456').digest('hex'));
  });

  test('codigosIguais aceita o código certo e rejeita o errado ou um hash malformado', () => {
    const hash = hashearCodigo('123456');
    expect(codigosIguais('123456', hash)).toBe(true);
    expect(codigosIguais('654321', hash)).toBe(false);
    expect(codigosIguais('123456', 'abc')).toBe(false); // tamanho diferente: não deve lançar
  });
});
