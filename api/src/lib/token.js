const jwt = require('jsonwebtoken');
const crypto = require('crypto');

// dispositivoId (claim `did`) é o id da linha em `dispositivos`, não o segredo do
// cookie — serve pra saber "qual aparelho é este" (ex: marcar "este aparelho" na
// lista de dispositivos) sem dar acesso a nada.
function gerarAccessToken(usuario, dispositivoId = null) {
  return jwt.sign(
    { sub: usuario.id, tipo: usuario.tipo, ...(dispositivoId ? { did: dispositivoId } : {}) },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || '15m' }
  );
}

function gerarRefreshTokenOpaco() {
  // Token opaco (não-JWT) para refresh: mais simples de revogar, guardado no banco.
  return crypto.randomBytes(48).toString('hex');
}

function gerarTokenAleatorio() {
  // Gera um número inteiro seguro entre 0 e 999999
  const max = 1000000;
  const randomNumber = crypto.randomInt(0, max);

  // Converte para string e preenche com zeros à esquerda se necessário (ex: 5 vira "000005")
  return randomNumber.toString().padStart(6, '0');
}

function verificarAccessToken(token) {
  const payload = jwt.verify(token, process.env.JWT_SECRET);
  return { id: payload.sub, tipo: payload.tipo, dispositivoId: payload.did || null };
}

function hashearToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// Valor aleatório de 256 bits guardado no cookie do aparelho. Alta entropia, então
// SHA-256 simples basta pro hash no banco (não precisa de bcrypt/HMAC).
function gerarIdentificadorDispositivo() {
  return crypto.randomBytes(32).toString('hex');
}

// Código de 6 dígitos tem só 1 milhão de combinações — SHA-256 puro seria
// quebrado em milissegundos se o banco vazasse. HMAC com segredo do servidor
// impede isso. Reusa JWT_SECRET (ponytail: um segredo próprio só se um dia
// precisar rotacionar um sem invalidar o outro).
function hashearCodigo(codigo) {
  return crypto.createHmac('sha256', process.env.JWT_SECRET).update(codigo).digest('hex');
}

function codigosIguais(codigo, hashGuardado) {
  const a = Buffer.from(hashearCodigo(codigo), 'hex');
  const b = Buffer.from(hashGuardado, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = {
  gerarAccessToken,
  verificarAccessToken,
  gerarRefreshTokenOpaco,
  gerarTokenAleatorio,
  hashearToken,
  gerarIdentificadorDispositivo,
  hashearCodigo,
  codigosIguais,
};
