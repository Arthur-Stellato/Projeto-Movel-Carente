import { api, setAccessToken } from './api';

async function registrar(dados) {
  const { data } = await api.post('/auth/registro', dados);
  return data.usuario;
}

async function login(email, senha) {
  const { data } = await api.post('/auth/login', { email, senha });
  setAccessToken(data.accessToken);
  return data.usuario;
}

// Aparelho novo: o login responde 403 DISPOSITIVO_NAO_CONFIRMADO e manda um código de
// 6 dígitos por e-mail; este endpoint troca o código pela sessão (mesmo formato do login).
async function confirmarDispositivo(email, codigo) {
  const { data } = await api.post('/auth/confirmar-dispositivo', { email, codigo });
  setAccessToken(data.accessToken);
  return data.usuario;
}

async function refresh() {
  const { data } = await api.post('/auth/refresh');
  setAccessToken(data.accessToken);
  return data.accessToken;
}

async function logout() {
  try {
    await api.post('/auth/logout');
  } finally {
    setAccessToken(null);
  }
}

async function esqueciSenha(email) {
  const { data } = await api.post('/auth/esqueci-senha', { email });
  return data.mensagem;
}

// O backend aceita UMA das duas credenciais do e-mail: o token do link ({ token }) ou o
// código de 6 dígitos com o e-mail ({ email, codigo }). Mandar as duas dá 400.
async function redefinirSenha({ token, email, codigo, novaSenha }) {
  const credencial = token ? { token } : { email, codigo };
  const { data } = await api.post('/auth/redefinir-senha', { ...credencial, novaSenha });
  return data;
}

async function reenviarVerificacao(email) {
  const { data } = await api.post('/auth/reenviar-verificacao', { email });
  return data.mensagem;
}

async function verificarEmail(token) {
  const { data } = await api.post('/auth/verificar-email', { token });
  return data;
}

export const authService = {
  registrar,
  login,
  confirmarDispositivo,
  refresh,
  logout,
  esqueciSenha,
  redefinirSenha,
  reenviarVerificacao,
  verificarEmail,
};
