// ADR de dispositivos × WebSocket: o handshake confere o aparelho no banco e as
// sessões encerradas por fora (revogar aparelho, trocar senha, desativar conta,
// reuso de refresh token) derrubam os sockets já abertos. Servidor de verdade +
// socket.io-client, mesmo setup de chat.socket.test.js.
const http = require('http');
const bcrypt = require('bcrypt');
const { io: ioClient } = require('socket.io-client');
const configurarSocket = require('../../src/socket');
const { gerarAccessToken } = require('../../src/lib/token');
const prisma = require('../../src/lib/prisma');
const usuarioService = require('../../src/services/usuario.service');
const authService = require('../../src/services/auth.service');

const USUARIO_A = '55555555-5555-4555-8555-555555555555';
const USUARIO_B = '66666666-6666-4666-8666-666666666666';
const DISP_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const DISP_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const DISP_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

let servidor;
let url;
const socketsAbertos = [];

beforeAll((done) => {
  servidor = http.createServer();
  configurarSocket(servidor);
  servidor.listen(0, () => {
    url = `http://localhost:${servidor.address().port}`;
    done();
  });
});

afterAll((done) => {
  servidor.close(done);
});

afterEach(() => {
  while (socketsAbertos.length) socketsAbertos.pop().disconnect();
});

// Handshake e o service de revogar usam findFirst: o default devolve um aparelho
// confiável do usuário A. Cada teste sobrescreve o que precisar.
beforeEach(() => {
  prisma.dispositivo.findFirst.mockResolvedValue({ id: DISP_1, usuarioId: USUARIO_A });
});

const token = (usuarioId, dispositivoId) => gerarAccessToken({ id: usuarioId, tipo: 'usuario' }, dispositivoId);

function conectar(tokenAcesso) {
  return new Promise((resolve, reject) => {
    const socket = ioClient(url, { auth: { token: tokenAcesso }, transports: ['websocket'], forceNew: true, reconnection: false });
    socketsAbertos.push(socket);
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', reject);
  });
}

// Resolve com o motivo da desconexão, ou 'continua conectado' depois de `ms`.
function destino(socket, ms = 400) {
  return new Promise((resolve) => {
    if (!socket.connected) return resolve('já desconectado');
    const t = setTimeout(() => resolve('continua conectado'), ms);
    socket.once('disconnect', (motivo) => { clearTimeout(t); resolve(motivo); });
    return undefined;
  });
}

describe('handshake confere o aparelho no banco', () => {
  test('token válido de aparelho confiável: conecta e a consulta usa TODOS os filtros de segurança', async () => {
    await conectar(token(USUARIO_A, DISP_1));

    expect(prisma.dispositivo.findFirst).toHaveBeenCalledWith({
      where: {
        id: DISP_1,
        usuarioId: USUARIO_A,
        confiavelEm: { not: null },
        revogadoEm: null,
        usuario: { ativo: true, deletadoEm: null },
      },
      select: { id: true },
    });
  });

  test('token SEM did: recusado com TOKEN_INVALIDO, sem nem consultar o banco', async () => {
    await expect(conectar(token(USUARIO_A, null))).rejects.toMatchObject({ data: { codigo: 'TOKEN_INVALIDO' } });

    expect(prisma.dispositivo.findFirst).not.toHaveBeenCalled();
  });

  test('token lixo/ausente não chega no banco e carrega o código certo', async () => {
    await expect(conectar('lixo')).rejects.toMatchObject({ data: { codigo: 'TOKEN_INVALIDO' } });
    await expect(conectar(undefined)).rejects.toMatchObject({ data: { codigo: 'TOKEN_AUSENTE' } });

    expect(prisma.dispositivo.findFirst).not.toHaveBeenCalled();
  });

  test('aparelho revogado / conta inativa / aparelho de outro dono (findFirst não acha): SESSAO_ENCERRADA', async () => {
    prisma.dispositivo.findFirst.mockResolvedValue(null);

    await expect(conectar(token(USUARIO_A, DISP_1))).rejects.toMatchObject({
      message: expect.stringMatching(/Sessão encerrada/),
      data: { codigo: 'SESSAO_ENCERRADA' },
    });
  });

  test('banco fora do ar: recusa (fail-closed) com ERRO_INTERNO, sem vazar o erro do banco', async () => {
    prisma.dispositivo.findFirst.mockRejectedValue(new Error('connection refused postgres:5432'));

    const erro = await conectar(token(USUARIO_A, DISP_1)).catch((e) => e);

    expect(erro.data.codigo).toBe('ERRO_INTERNO');
    expect(erro.message).not.toMatch(/postgres|5432|refused/);
  });
});

describe('expulsão de sockets já abertos', () => {
  test('revogar um aparelho derruba só os sockets DELE; outro aparelho do mesmo dono e outro usuário seguem conectados', async () => {
    const a1 = await conectar(token(USUARIO_A, DISP_1));
    const a2 = await conectar(token(USUARIO_A, DISP_2));
    const b = await conectar(token(USUARIO_B, DISP_B));
    prisma.dispositivo.findFirst.mockResolvedValue({ id: DISP_1, usuarioId: USUARIO_A }); // o service procura o aparelho

    const resultados = Promise.all([destino(a1), destino(a2), destino(b)]);
    await usuarioService.revogarDispositivo(USUARIO_A, DISP_1, { ipOrigem: '1.1.1.1', userAgent: 'x' });

    expect(await resultados).toEqual(['io server disconnect', 'continua conectado', 'continua conectado']);
  });

  test('depois do revoke, reconectar com o MESMO access token ainda válido é recusado (é o A que fecha o buraco)', async () => {
    const tokenDoInvasor = token(USUARIO_A, DISP_1);
    const socket = await conectar(tokenDoInvasor);
    const caiu = destino(socket);

    await usuarioService.revogarDispositivo(USUARIO_A, DISP_1);
    expect(await caiu).toBe('io server disconnect');

    prisma.dispositivo.findFirst.mockResolvedValue(null); // o banco agora diz: revogado
    await expect(conectar(tokenDoInvasor)).rejects.toMatchObject({ data: { codigo: 'SESSAO_ENCERRADA' } });
  });

  test('alterar a senha derruba TODOS os sockets do usuário, não os dos outros', async () => {
    const a1 = await conectar(token(USUARIO_A, DISP_1));
    const a2 = await conectar(token(USUARIO_A, DISP_2));
    const b = await conectar(token(USUARIO_B, DISP_B));
    prisma.usuario.findUnique.mockResolvedValue({ id: USUARIO_A, senhaHash: 'hash' });
    jest.spyOn(bcrypt, 'compare').mockResolvedValue(true);

    const resultados = Promise.all([destino(a1), destino(a2), destino(b)]);
    await usuarioService.alterarSenha(USUARIO_A, { senhaAtual: 'antiga123', novaSenha: 'NovaSenha@123' });

    expect(await resultados).toEqual(['io server disconnect', 'io server disconnect', 'continua conectado']);
  });

  test('senha ERRADA em alterarSenha não derruba ninguém', async () => {
    const a1 = await conectar(token(USUARIO_A, DISP_1));
    prisma.usuario.findUnique.mockResolvedValue({ id: USUARIO_A, senhaHash: 'hash' });
    jest.spyOn(bcrypt, 'compare').mockResolvedValue(false);

    const resultado = destino(a1);
    await expect(usuarioService.alterarSenha(USUARIO_A, { senhaAtual: 'errada', novaSenha: 'NovaSenha@123' })).rejects.toMatchObject({ status: 403 });

    expect(await resultado).toBe('continua conectado');
  });

  test('redefinir a senha (esqueci minha senha) derruba os sockets do dono da conta', async () => {
    const a1 = await conectar(token(USUARIO_A, DISP_1));
    const b = await conectar(token(USUARIO_B, DISP_B));
    prisma.tokenUsuario.findUnique.mockResolvedValue({
      id: 't1', usuarioId: USUARIO_A, tipo: 'recuperacao_senha', usado: false, expiraEm: new Date(Date.now() + 60000),
    });

    const resultados = Promise.all([destino(a1), destino(b)]);
    prisma.tokenUsuario.updateMany.mockResolvedValue({ count: 1 });
    await authService.redefinirSenha({ token: 'a'.repeat(96), novaSenha: 'NovaSenha@123' });

    expect(await resultados).toEqual(['io server disconnect', 'continua conectado']);
  });

  test('desativar a conta (admin) derruba os sockets do usuário desativado', async () => {
    const a1 = await conectar(token(USUARIO_A, DISP_1));
    const b = await conectar(token(USUARIO_B, DISP_B));
    prisma.usuario.findUnique.mockResolvedValue({ id: USUARIO_A, email: 'a@example.com' });

    const resultados = Promise.all([destino(a1), destino(b)]);
    await usuarioService.desativarConta(USUARIO_A, USUARIO_B);

    expect(await resultados).toEqual(['io server disconnect', 'continua conectado']);
  });

  test('reuso de refresh token revogado (possível roubo) derruba os sockets; refresh de aparelho REVOGADO pelo dono não', async () => {
    const a1 = await conectar(token(USUARIO_A, DISP_1));
    const registro = { id: 'rt-1', usuarioId: USUARIO_A, token: 'tok', revogado: true, dispositivoId: DISP_1 };
    prisma.refreshToken.findUnique.mockResolvedValue(registro);

    // 1) aparelho já revogado pelo dono tentando renovar: esperado, não é roubo → ninguém cai
    prisma.dispositivo.findUnique.mockResolvedValue({ id: DISP_1, revogadoEm: new Date() });
    const semQueda = destino(a1, 300);
    await expect(authService.renovarAccessToken('tok')).rejects.toMatchObject({ status: 401 });
    expect(await semQueda).toBe('continua conectado');

    // 2) aparelho NÃO revogado reusando token rotacionado: sinal de roubo → sessões e sockets caem
    prisma.dispositivo.findUnique.mockResolvedValue({ id: DISP_1, revogadoEm: null });
    prisma.refreshToken.updateMany.mockResolvedValue({});
    const queda = destino(a1);
    await expect(authService.renovarAccessToken('tok')).rejects.toMatchObject({ status: 401 });
    expect(await queda).toBe('io server disconnect');
  });

  test('o cliente NÃO reconecta sozinho depois de expulso (sem loop de reconexão contra o servidor)', async () => {
    const socket = ioClient(url, { auth: { token: token(USUARIO_A, DISP_1) }, transports: ['websocket'], forceNew: true, reconnection: true, reconnectionDelay: 30 });
    socketsAbertos.push(socket);
    await new Promise((resolve, reject) => { socket.on('connect', resolve); socket.on('connect_error', reject); });
    prisma.dispositivo.findFirst.mockClear();

    const caiu = destino(socket);
    await usuarioService.revogarDispositivo(USUARIO_A, DISP_1);
    expect(await caiu).toBe('io server disconnect');
    await new Promise((r) => setTimeout(r, 250));

    expect(socket.connected).toBe(false);
  });
});

describe('sessoesSocket sem io registrado (worker, testes de service)', () => {
  test('as funções viram no-op e não lançam', () => {
    jest.isolateModules(() => {
      const sessoes = require('../../src/lib/sessoesSocket');
      expect(() => sessoes.desconectarUsuario(USUARIO_A)).not.toThrow();
      expect(() => sessoes.desconectarDispositivo(DISP_1)).not.toThrow();
      expect(() => sessoes.desconectarUsuario(undefined)).not.toThrow();
    });
  });
});
