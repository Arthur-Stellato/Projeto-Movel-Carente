// Ponte entre os services (REST) e o Socket.IO: quando uma sessão é encerrada por
// fora do socket (aparelho revogado, senha trocada, conta desativada), os sockets
// que já estavam abertos precisam cair junto — o handshake só confere o token uma
// vez, então sem isso a conexão sobrevive ao revoke por horas.
//
// Cada socket entra em duas salas ao conectar (ver src/socket/index.js):
//   usuario:<id>      -> derruba todas as conexões do usuário
//   dispositivo:<id>  -> derruba só as conexões daquele aparelho
//
// O `io` é registrado por configurarSocket(). Fora do processo da API (worker, testes
// de service) ele nunca é registrado, e as funções viram no-op.
// ponytail: só vale com UMA instância da API (mesmo limite da presença em memória);
// com várias, precisa do adapter Redis do Socket.IO — io.in(sala).disconnectSockets()
// passa a funcionar entre instâncias sem mudar nada aqui.
let io = null;

const salaUsuario = (usuarioId) => `usuario:${usuarioId}`;
const salaDispositivo = (dispositivoId) => `dispositivo:${dispositivoId}`;

function registrarIo(instancia) {
  io = instancia;
}

function desconectarUsuario(usuarioId) {
  if (io && usuarioId) io.in(salaUsuario(usuarioId)).disconnectSockets(true);
}

function desconectarDispositivo(dispositivoId) {
  if (io && dispositivoId) io.in(salaDispositivo(dispositivoId)).disconnectSockets(true);
}

module.exports = { salaUsuario, salaDispositivo, registrarIo, desconectarUsuario, desconectarDispositivo };
