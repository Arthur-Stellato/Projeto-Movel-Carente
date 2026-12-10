const Joi = require('joi');
const { senhaForte } = require('./comuns');

// POST /auth/login — só checa presença aqui. Formato de email e força de
// senha NÃO se aplicam no login: a senha pode ter sido criada sob regras
// antigas, e a mensagem de erro é sempre genérica por segurança (não revela
// se o problema foi o email ou a senha) — quem faz essa checagem final é o
// próprio auth.service, comparando o hash.
const login = Joi.object({
  email: Joi.string().trim().required(),
  senha: Joi.string().required(),
}).messages({
  'any.required': 'Email e senha são obrigatórios',
  'string.empty': 'Email e senha são obrigatórios',
});

// POST /auth/confirmar-dispositivo — e-mail + código de 6 dígitos. O formato do
// código é checado aqui (fail rápido), mas toda falha de negócio devolve a mesma
// mensagem genérica do service.
const confirmarDispositivo = Joi.object({
  email: Joi.string().trim().required(),
  codigo: Joi.string().trim().pattern(/^\d{6}$/).required().messages({
    'string.pattern.base': 'Código deve ter 6 dígitos',
  }),
}).messages({
  'any.required': 'Email e código são obrigatórios',
  'string.empty': 'Email e código são obrigatórios',
});

// POST /auth/esqueci-senha e /auth/reenviar-verificacao — mesmo formato.
// Validação de formato aqui é só uma melhoria de UX (erro imediato em vez de
// esperar a resposta genérica); a resposta em si continua genérica de
// propósito nos dois casos, pra não revelar se a conta existe.
const emailParaAcao = Joi.object({
  email: Joi.string().trim().email({ tlds: false }).required().messages({
    'any.required': 'Email é obrigatório',
    'string.empty': 'Email é obrigatório',
    'string.email': 'Email inválido',
  }),
});

// POST /auth/redefinir-senha — duas formas, exatamente uma por pedido:
//   { token, novaSenha }          link do e-mail (token longo, 256 bits)
//   { email, codigo, novaSenha }  código de 6 dígitos digitado (precisa do e-mail)
// Token com menos de 32 caracteres nunca é válido (o do link tem 96), então já cai
// aqui, sem consultar o banco — inclusive o "código de 6 dígitos colado no campo token".
const redefinirSenha = Joi.object({
  token: Joi.string().trim().min(32).max(256),
  email: Joi.string().trim(),
  codigo: Joi.string().trim().pattern(/^\d{6}$/).messages({
    'string.pattern.base': 'Código deve ter 6 dígitos',
  }),
  novaSenha: senhaForte.required(),
})
  .xor('token', 'codigo')
  .with('codigo', 'email')
  .messages({
    'any.required': 'Nova senha é obrigatória',
    'string.empty': 'Token, código e nova senha não podem ser vazios',
    'string.min': 'Token inválido ou expirado',
    'object.missing': 'Informe o link recebido por email, ou o email e o código',
    'object.xor': 'Use o link recebido por email OU o email e o código, não os dois',
    'object.with': 'Informe também o email junto com o código',
  });

// POST /auth/verificar-email
const verificarEmail = Joi.object({
  token: Joi.string().required(),
}).messages({
  'any.required': 'Token é obrigatório',
  'string.empty': 'Token é obrigatório',
});

module.exports = { login, confirmarDispositivo, emailParaAcao, redefinirSenha, verificarEmail };
