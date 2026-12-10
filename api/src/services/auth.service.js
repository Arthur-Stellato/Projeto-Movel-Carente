const bcrypt = require('bcrypt');
const prisma = require('../lib/prisma');
const {
  gerarAccessToken, gerarRefreshTokenOpaco, gerarTokenAleatorio, hashearToken,
  gerarIdentificadorDispositivo, hashearCodigo, codigosIguais,
} = require('../lib/token');
const { registrarEventoOutbox } = require('../lib/outbox');
const { sanitizarUsuario, escaparHtml } = require('../lib/sanitizar');
const { normalizarEmail } = require('../lib/validadores');
const { origensPermitidas } = require('../lib/origensPermitidas');
const { nomeDoDispositivo, registrarEventoAcesso } = require('../lib/eventosAcesso');
const { desconectarUsuario } = require('../lib/sessoesSocket');
const logger = require('../lib/logger');

const SALT_ROUNDS = 10;
const MAX_TENTATIVAS_LOGIN = 5;
const BLOQUEIO_MINUTOS = 15;
const REFRESH_TOKEN_DIAS = 7;
const RECUPERACAO_SENHA_MINUTOS = 30;
const VERIFICACAO_EMAIL_HORAS = 24;

// ADR de dispositivos confiáveis: aparelho desconhecido só ganha sessão depois de
// confirmar um código enviado por e-mail.
const CODIGO_DISPOSITIVO_MINUTOS = 15;
const MAX_TENTATIVAS_CODIGO = 3;
const LIMITE_CODIGOS_POR_HORA = 5;
const LIMITE_CODIGOS_POR_DIA = 10;
const FORMATO_IDENTIFICADOR = /^[0-9a-f]{64}$/;

const { ErroDominio } = require('../lib/erros');
class ErroAutenticacao extends ErroDominio {}

// Hash fixo, sem relação com nenhuma conta real — usado só pra igualar o tempo
// de resposta entre "email não existe" e "email existe, senha errada". Sem
// isso, a ausência de usuário pularia o bcrypt.compare (lento de propósito) e
// responderia visivelmente mais rápido, o que sozinho já entregaria a
// diferença por timing.
const HASH_DUMMY_PARA_TIMING = bcrypt.hashSync('nenhuma-conta-usa-esta-senha', SALT_ROUNDS);

// Formato de email/senha já vem validado pelo middleware Joi (rota /auth/login) —
// aqui só cabe a lógica de negócio (conta existe, está ativa, senha confere).
//
// ORDEM IMPORTA: a senha é conferida ANTES de qualquer checagem de estado da
// conta (ativo, email verificado, bloqueio). Se fosse ao contrário, mandar
// *qualquer senha* pra um email cadastrado já revelaria "essa conta existe e
// está desativada/não verificada/bloqueada" sem nunca precisar acertar a
// senha de verdade — um jeito de enumerar contas cadastradas mesmo com a
// mensagem de erro genérica. Só depois de provar que conhece a senha é que
// faz sentido (e é seguro) contar por que o login não pode prosseguir.
//
// DISPOSITIVO: com a senha provada, o aparelho é identificado pelo cookie
// `dispositivoId`. Aparelho confiável entra direto; aparelho novo (ou revogado) NÃO
// recebe token nenhum — recebe um código por e-mail e a resposta { dispositivoPendente }.
// Se o e-mail atrasar, o login espera: nunca passa sem o código. O fluxo termina em
// confirmarDispositivo().
async function login({ email, senha, userAgent, ipOrigem, identificadorDispositivo }) {
  const usuario = await prisma.usuario.findUnique({ where: { email: normalizarEmail(email) } });

  const senhaValida = await bcrypt.compare(senha, usuario?.senhaHash || HASH_DUMMY_PARA_TIMING);

  // Mensagem genérica propositalmente, para não revelar se o email existe
  if (!usuario || !usuario.senhaHash || !senhaValida) {
    if (usuario) {
      await registrarTentativaFalha(usuario);
      await registrarEventoAcesso({ usuarioId: usuario.id, tipo: 'login_falho', ipOrigem, userAgent });
    }
    throw new ErroAutenticacao('Email ou senha inválidos', 401);
  }

  if (!usuario.ativo) {
    throw new ErroAutenticacao('Conta desativada. Entre em contato com o suporte', 403);
  }

  // Login deixou de exigir email verificado (decisão consciente — ver conversa
  // sobre acesso graduado): a conta entra normalmente, mas fica restrita nas
  // ações que dependem de contato real (anunciar, solicitar, conversar, avaliar),
  // barradas pelo middleware exigirEmailVerificado nessas rotas específicas.

  if (usuario.bloqueadoAte && usuario.bloqueadoAte > new Date()) {
    const minutosRestantes = Math.ceil((usuario.bloqueadoAte - new Date()) / 60000);
    throw new ErroAutenticacao(
      `Conta temporariamente bloqueada. Tente novamente em ${minutosRestantes} minuto(s)`,
      403
    );
  }

  // Login bem-sucedido: zera tentativas e bloqueio
  await prisma.usuario.update({
    where: { id: usuario.id },
    data: { tentativasLoginFalhas: 0, bloqueadoAte: null },
  });

  // Cookie fora do formato esperado (adulterado, lixo) é ignorado: nasce um
  // identificador novo, e o aparelho cai no caminho "desconhecido".
  const identificador = FORMATO_IDENTIFICADOR.test(identificadorDispositivo || '')
    ? identificadorDispositivo
    : gerarIdentificadorDispositivo();
  const identificadorHash = hashearToken(identificador);

  const dispositivo = await prisma.dispositivo.findUnique({
    where: { usuarioId_identificadorHash: { usuarioId: usuario.id, identificadorHash } },
  });

  if (dispositivo?.confiavelEm && !dispositivo.revogadoEm) {
    await prisma.dispositivo.update({ where: { id: dispositivo.id }, data: { ultimoAcessoEm: new Date() } });
    await registrarEventoAcesso({ usuarioId: usuario.id, dispositivoId: dispositivo.id, tipo: 'login_ok', ipOrigem, userAgent });

    const accessToken = gerarAccessToken(usuario, dispositivo.id);
    const refreshToken = await criarRefreshToken(usuario.id, userAgent, ipOrigem, dispositivo.id);
    return { usuario: sanitizarUsuario(usuario), accessToken, refreshToken, identificadorDispositivo: identificador };
  }

  return pedirConfirmacaoDispositivo(usuario, identificador, identificadorHash, { userAgent, ipOrigem });
}

// Aparelho desconhecido: confere os tetos, cria (ou reaproveita) o registro do
// aparelho e manda o código. Os tetos são POR CONTA, não por aparelho — o cliente
// escolhe o cookie, então limpar o cookie (ou aba anônima) criaria "aparelhos novos"
// à vontade e zeraria qualquer limite por aparelho. Trocar a senha zera a contagem
// (limiteCodigosZeradoEm), pra o dono não ficar travado depois de expulsar o invasor.
async function pedirConfirmacaoDispositivo(usuario, identificador, identificadorHash, { userAgent, ipOrigem }) {
  const agora = Date.now();
  const desde = (ms) => {
    const inicio = new Date(agora - ms);
    const zerado = usuario.limiteCodigosZeradoEm;
    return zerado && zerado > inicio ? zerado : inicio;
  };
  const [naHora, noDia] = await Promise.all([
    prisma.codigoDispositivo.count({ where: { usuarioId: usuario.id, criadoEm: { gt: desde(60 * 60 * 1000) } } }),
    prisma.codigoDispositivo.count({ where: { usuarioId: usuario.id, criadoEm: { gt: desde(24 * 60 * 60 * 1000) } } }),
  ]);
  if (naHora >= LIMITE_CODIGOS_POR_HORA || noDia >= LIMITE_CODIGOS_POR_DIA) {
    throw new ErroAutenticacao(
      'Muitos códigos solicitados para esta conta. Tente novamente mais tarde',
      429,
      'LIMITE_CODIGOS_DISPOSITIVO'
    );
  }

  // upsert (não find + create): dois logins simultâneos do mesmo aparelho novo não
  // estouram a unique (usuarioId, identificadorHash).
  const dispositivo = await prisma.dispositivo.upsert({
    where: { usuarioId_identificadorHash: { usuarioId: usuario.id, identificadorHash } },
    update: {},
    create: { usuarioId: usuario.id, identificadorHash, nome: nomeDoDispositivo(userAgent) },
  });

  const codigo = gerarTokenAleatorio();
  const expiraEm = new Date(agora + CODIGO_DISPOSITIVO_MINUTOS * 60000);

  await prisma.$transaction([
    // Código anterior ainda não usado deste aparelho morre: vale sempre o mais recente.
    prisma.codigoDispositivo.updateMany({
      where: { dispositivoId: dispositivo.id, usadoEm: null },
      data: { usadoEm: new Date() },
    }),
    prisma.codigoDispositivo.create({
      data: { usuarioId: usuario.id, dispositivoId: dispositivo.id, codigoHash: hashearCodigo(codigo), expiraEm },
    }),
    prisma.eventoAcesso.create({
      data: {
        usuarioId: usuario.id,
        dispositivoId: dispositivo.id,
        tipo: 'dispositivo_novo',
        ipOrigem,
        userAgent: userAgent ? userAgent.slice(0, 255) : null,
      },
    }),
    registrarEventoOutbox('email', {
      para: usuario.email,
      assunto: 'Confirme seu novo dispositivo — MóvelCarente',
      html: `
        <p>Olá, ${escaparHtml(usuario.primeiroNome)}!</p>
        <p>Alguém acabou de entrar na sua conta com a senha correta a partir de um dispositivo novo:
           <strong>${escaparHtml(nomeDoDispositivo(userAgent))}</strong> (IP ${escaparHtml(ipOrigem)}).</p>
        <p>Se foi você, digite o código abaixo na tela de login (válido por ${CODIGO_DISPOSITIVO_MINUTOS} minutos; se pedir de novo, vale só o mais recente):</p>
        <p><strong style="font-size: 24px; letter-spacing: 4px;">${codigo}</strong></p>
        <p>Se NÃO foi você, não passe o código a ninguém e troque sua senha agora.</p>
      `,
    }),
  ]);

  return {
    dispositivoPendente: true,
    identificadorDispositivo: identificador,
    // Mesmo opt-in explícito das outras rotas (EXPOR_TOKENS_DEV) — nunca por padrão.
    ...(process.env.EXPOR_TOKENS_DEV === 'true' ? { codigoConfirmacao: codigo } : {}),
  };
}

// Segunda etapa do login em aparelho novo: e-mail + código (+ o cookie do aparelho).
// Não pede a senha de novo — o código só existe porque a senha já foi provada no
// login, e ele tem 15 min e 3 tentativas. Toda falha devolve a MESMA mensagem
// genérica (conta inexistente, aparelho sem código, código errado, expirado).
async function confirmarDispositivo({ email, codigo, userAgent, ipOrigem, identificadorDispositivo }) {
  const invalido = () => new ErroAutenticacao('Código inválido ou expirado', 401);

  if (!FORMATO_IDENTIFICADOR.test(identificadorDispositivo || '')) throw invalido();

  const usuario = await prisma.usuario.findUnique({ where: { email: normalizarEmail(email) } });
  if (!usuario || !usuario.ativo) throw invalido();

  const dispositivo = await prisma.dispositivo.findUnique({
    where: { usuarioId_identificadorHash: { usuarioId: usuario.id, identificadorHash: hashearToken(identificadorDispositivo) } },
  });
  if (!dispositivo) throw invalido();

  const registro = await prisma.codigoDispositivo.findFirst({
    where: { dispositivoId: dispositivo.id, usadoEm: null, expiraEm: { gt: new Date() } },
    orderBy: { criadoEm: 'desc' },
  });
  if (!registro) throw invalido();

  // A tentativa é consumida ANTES de comparar, num update condicional atômico
  // (tentativas < máximo). Ler, comparar e só depois incrementar deixaria requisições
  // paralelas passarem de 3 chutes.
  const tentativa = await prisma.codigoDispositivo.updateMany({
    where: { id: registro.id, usadoEm: null, tentativas: { lt: MAX_TENTATIVAS_CODIGO } },
    data: { tentativas: { increment: 1 } },
  });
  if (tentativa.count === 0) throw invalido();
  if (!codigosIguais(codigo, registro.codigoHash)) throw invalido();

  // Uso único: duas confirmações simultâneas com o código certo só deixam uma passar.
  const consumo = await prisma.codigoDispositivo.updateMany({
    where: { id: registro.id, usadoEm: null },
    data: { usadoEm: new Date() },
  });
  if (consumo.count === 0) throw invalido();

  const agora = new Date();
  await prisma.$transaction([
    // revogadoEm = null: aparelho que o dono revogou e que volta a provar o código
    // (senha + e-mail) é aceito de novo.
    prisma.dispositivo.update({
      where: { id: dispositivo.id },
      data: { confiavelEm: agora, revogadoEm: null, ultimoAcessoEm: agora },
    }),
    prisma.eventoAcesso.create({
      data: {
        usuarioId: usuario.id,
        dispositivoId: dispositivo.id,
        tipo: 'login_ok',
        ipOrigem,
        userAgent: userAgent ? userAgent.slice(0, 255) : null,
      },
    }),
    registrarEventoOutbox('email', {
      para: usuario.email,
      assunto: 'Novo dispositivo confirmado na sua conta — MóvelCarente',
      html: `
        <p>Olá, ${escaparHtml(usuario.primeiroNome)}!</p>
        <p>Um novo dispositivo foi confirmado na sua conta: <strong>${escaparHtml(dispositivo.nome || nomeDoDispositivo(userAgent))}</strong> (IP ${escaparHtml(ipOrigem)}).</p>
        <p>Se não foi você, troque sua senha agora e revogue o dispositivo na lista de dispositivos do seu perfil.</p>
      `,
    }),
  ]);

  const accessToken = gerarAccessToken(usuario, dispositivo.id);
  const refreshToken = await criarRefreshToken(usuario.id, userAgent, ipOrigem, dispositivo.id);
  return { usuario: sanitizarUsuario(usuario), accessToken, refreshToken };
}

async function registrarTentativaFalha(usuario) {
  const tentativas = (usuario.tentativasLoginFalhas || 0) + 1;

  if (tentativas >= MAX_TENTATIVAS_LOGIN) {
    await prisma.usuario.update({
      where: { id: usuario.id },
      data: {
        bloqueadoAte: new Date(Date.now() + BLOQUEIO_MINUTOS * 60000),
        tentativasLoginFalhas: 0, // zera o contador ao aplicar o bloqueio
      },
    });
  } else {
    // Incremento atômico no banco para evitar perda de contagem sob concorrência
    await prisma.usuario.update({
      where: { id: usuario.id },
      data: { tentativasLoginFalhas: { increment: 1 } },
    });
  }
}

async function criarRefreshToken(usuarioId, userAgent, ipOrigem, dispositivoId = null) {
  const token = gerarRefreshTokenOpaco();
  const expiraEm = new Date(Date.now() + REFRESH_TOKEN_DIAS * 24 * 60 * 60 * 1000);

  await prisma.refreshToken.create({
    // slice: a coluna é VarChar(255) e o header User-Agent pode ser bem maior —
    // sem cortar, o login estouraria com 500 pra um user-agent longo.
    data: { usuarioId, token, userAgent: userAgent ? userAgent.slice(0, 255) : userAgent, ipOrigem, expiraEm, dispositivoId },
  });

  return token;
}

async function renovarAccessToken(refreshToken, userAgent, ipOrigem) {
  if (!refreshToken) {
    throw new ErroAutenticacao('Refresh token não fornecido', 401);
  }

  const registro = await prisma.refreshToken.findUnique({ where: { token: refreshToken } });

  if (!registro) {
    throw new ErroAutenticacao('Refresh token inválido ou expirado', 401);
  }

  // Reuso de um token já rotacionado (revogado) é sinal de possível roubo — alguém
  // está tentando usar uma cópia antiga do token, depois que ele já foi trocado por
  // um novo num refresh legítimo anterior. Resposta: revoga TODAS as sessões ativas
  // desse usuário, forçando login de novo em todo lugar (contém o estrago em vez de
  // só negar essa tentativa específica).
  if (registro.revogado) {
    // Exceção: token revogado porque o DONO revogou o aparelho na lista de
    // dispositivos. O aparelho revogado ainda tentando renovar é esperado e não
    // indica roubo — sem esta checagem, um aparelho revogado (do invasor, aliás)
    // derrubaria TODAS as sessões legítimas do dono só por insistir no refresh.
    if (registro.dispositivoId) {
      const dispositivo = await prisma.dispositivo.findUnique({ where: { id: registro.dispositivoId } });
      if (dispositivo?.revogadoEm) {
        throw new ErroAutenticacao('Refresh token inválido ou expirado', 401);
      }
    }
    await prisma.refreshToken.updateMany({
      where: { usuarioId: registro.usuarioId, revogado: false },
      data: { revogado: true },
    });
    // Possível roubo: os sockets de chat já abertos também caem (não passam pelo refresh).
    desconectarUsuario(registro.usuarioId);
    throw new ErroAutenticacao('Refresh token inválido ou expirado', 401);
  }

  if (registro.expiraEm < new Date()) {
    throw new ErroAutenticacao('Refresh token inválido ou expirado', 401);
  }

  const usuario = await prisma.usuario.findUnique({ where: { id: registro.usuarioId } });
  if (!usuario || !usuario.ativo) {
    throw new ErroAutenticacao('Usuário inválido', 401);
  }

  // Rotação: o token usado aqui morre, um novo é emitido no lugar dele. Sem isso, o
  // mesmo refresh token continuaria válido pelos 7 dias inteiros, não importa quantas
  // vezes fosse usado — se vazasse, um atacante poderia usá-lo repetidamente sem
  // nenhum sinal de alerta até ele expirar sozinho.
  const novoToken = gerarRefreshTokenOpaco();
  const novaExpiracao = new Date(Date.now() + REFRESH_TOKEN_DIAS * 24 * 60 * 60 * 1000);

  await prisma.$transaction([
    prisma.refreshToken.update({ where: { id: registro.id }, data: { revogado: true } }),
    prisma.refreshToken.create({
      data: {
        usuarioId: usuario.id,
        token: novoToken,
        userAgent: userAgent ? userAgent.slice(0, 255) : userAgent,
        ipOrigem,
        expiraEm: novaExpiracao,
        // A rotação mantém o vínculo com o aparelho — sem isso a sessão "sairia"
        // da lista de dispositivos na primeira renovação.
        dispositivoId: registro.dispositivoId,
      },
    }),
  ]);

  const accessToken = gerarAccessToken(usuario, registro.dispositivoId);
  return { accessToken, refreshToken: novoToken };
}

async function logout(refreshToken) {
  if (!refreshToken) return;
  await prisma.refreshToken.updateMany({
    where: { token: refreshToken },
    data: { revogado: true },
  });
}

// Recuperação de senha (e-mail leva DUAS credenciais do mesmo pedido, as duas fazem a
// mesma coisa e se consomem juntas — usar uma queima a outra):
//   - código de 6 dígitos, digitado: exige o e-mail, 3 tentativas, guardado como HMAC
//     (codigoHash). Código curto sozinho é chutável, então o contador é o que protege.
//   - link com token longo (256 bits), atalho que dispensa digitar: guardado como SHA-256
//     (token). Inchutável, então não tem contador — e por isso o atacante que queima as
//     3 tentativas do código não impede o dono de usar o link.
// Tetos por CONTA, como nos códigos de dispositivo: 5 pedidos/hora e 10/dia.
async function solicitarRecuperacaoSenha(email) {
  const usuario = await prisma.usuario.findUnique({ where: { email: normalizarEmail(email) } });

  // Não revela se o email existe ou não (evita enumeração de contas)
  if (!usuario) return;

  const agora = Date.now();
  const [naHora, noDia] = await Promise.all([
    prisma.tokenUsuario.count({ where: { usuarioId: usuario.id, tipo: 'recuperacao_senha', criadoEm: { gt: new Date(agora - 60 * 60 * 1000) } } }),
    prisma.tokenUsuario.count({ where: { usuarioId: usuario.id, tipo: 'recuperacao_senha', criadoEm: { gt: new Date(agora - 24 * 60 * 60 * 1000) } } }),
  ]);
  if (naHora >= LIMITE_CODIGOS_POR_HORA || noDia >= LIMITE_CODIGOS_POR_DIA) {
    // Resposta idêntica à de sucesso (quem chama não descobre que bateu no teto) e sem
    // e-mail: o teto também segura quem usa o endpoint pra encher a caixa de entrada alheia.
    logger.warn({ usuarioId: usuario.id }, '[auth] Teto de pedidos de recuperação de senha atingido');
    return;
  }

  const codigo = gerarTokenAleatorio();
  const token = gerarRefreshTokenOpaco(); // 48 bytes aleatórios em hex
  const expiraEm = new Date(agora + RECUPERACAO_SENHA_MINUTOS * 60000);

  const baseUrl = (process.env.FRONTEND_URL || origensPermitidas()[0] || 'http://localhost:5173').replace(/\/+$/, '');
  // Token no fragmento (#), não na query (?): o fragmento nunca vai pro servidor, nem
  // pro cabeçalho Referer, nem pros logs de acesso — o token só existe no navegador.
  const linkRedefinicao = `${baseUrl}/redefinir-senha#token=${token}`;

  // As 3 escritas viram uma transação só: invalida pedido antigo, cria o novo (só hashes
  // no banco), e grava o evento de email pendente com as credenciais cruas.
  await prisma.$transaction([
    prisma.tokenUsuario.updateMany({
      where: { usuarioId: usuario.id, tipo: 'recuperacao_senha', usado: false },
      data: { usado: true },
    }),
    prisma.tokenUsuario.create({
      data: {
        usuarioId: usuario.id,
        tipo: 'recuperacao_senha',
        token: hashearToken(token),
        codigoHash: hashearCodigo(codigo),
        expiraEm,
      },
    }),
    registrarEventoOutbox('email', {
      para: usuario.email,
      assunto: 'Recuperação de senha — MóvelCarente',
      html: `
        <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; color: #24302b; line-height: 1.6;">
          <h2 style="color: #1f4d3d; margin-bottom: 16px;">Recuperação de senha</h2>
          <p>Olá, <strong>${escaparHtml(usuario.primeiroNome)}</strong>!</p>
          <p>Recebemos um pedido de redefinição de senha. Para escolher uma nova senha, basta clicar no botão abaixo:</p>
          <div style="margin: 28px 0; text-align: center;">
            <a href="${linkRedefinicao}" style="display: inline-block; background-color: #1f4d3d; color: #ffffff; padding: 12px 28px; text-decoration: none; border-radius: 6px; font-weight: bold; font-size: 16px;">
              Redefinir minha senha
            </a>
          </div>
          <p>Ou, se preferir, digite este código na tela de redefinição (junto com o seu e-mail):</p>
          <div style="background-color: #f7f4ee; border: 1px solid #e3ddc9; padding: 14px; text-align: center; border-radius: 6px; font-size: 24px; letter-spacing: 4px; font-weight: bold; color: #1f4d3d; margin: 16px 0;">
            ${codigo}
          </div>
          <p style="margin-top: 20px; font-size: 13px; color: #5b6b62;">
            O link e o código valem por ${RECUPERACAO_SENHA_MINUTOS} minutos e só podem ser usados uma vez.<br>
            Se o botão não funcionar, copie e cole este link no navegador:<br>
            <span style="word-break: break-all;">${linkRedefinicao}</span>
          </p>
          <p style="font-size: 13px; color: #5b6b62;">Se você não pediu isso, pode ignorar este email com segurança — sua senha continua a mesma.</p>
        </div>
      `,
    }),
  ]);

  // Devolvido na resposta só quando alguém liga EXPOR_TOKENS_DEV=true de propósito
  // (nunca por padrão, e nunca só por causa de NODE_ENV) — evita que esquecer de
  // setar NODE_ENV=production num deploy de verdade vire, sozinho, um jeito de
  // qualquer pessoa pedir redefinição de senha de um email que ela souber e ler
  // as credenciais direto na resposta, sem precisar acessar a caixa de entrada de ninguém.
  if (process.env.EXPOR_TOKENS_DEV === 'true') {
    return { token, codigo };
  }
}

const erroLinkRedefinicao = () => new ErroAutenticacao('Token inválido ou expirado', 401);
const erroCodigoRedefinicao = () => new ErroAutenticacao('Código inválido ou expirado', 401);

// Link: o token é inchutável, então só confere validade e consome (uso único, atômico —
// duas requisições simultâneas com o mesmo link: só uma passa).
async function consumirLinkRedefinicao(token) {
  const registro = await prisma.tokenUsuario.findUnique({ where: { token: hashearToken(token) } });

  if (
    !registro ||
    registro.tipo !== 'recuperacao_senha' ||
    registro.usado ||
    registro.expiraEm < new Date()
  ) {
    throw erroLinkRedefinicao();
  }

  const consumo = await prisma.tokenUsuario.updateMany({ where: { id: registro.id, usado: false }, data: { usado: true } });
  if (consumo?.count !== 1) throw erroLinkRedefinicao();
  return registro;
}

// Código: 6 dígitos são chutáveis, então (1) exige o e-mail pra saber DE QUEM é o pedido,
// (2) gasta uma das 3 tentativas ANTES de comparar (update condicional atômico — rajada
// paralela não ganha tentativas extras) e (3) todo erro devolve a mesma resposta.
async function consumirCodigoRedefinicao(email, codigo) {
  const usuario = await prisma.usuario.findUnique({ where: { email: normalizarEmail(email) } });
  if (!usuario) throw erroCodigoRedefinicao();

  const registro = await prisma.tokenUsuario.findFirst({
    where: {
      usuarioId: usuario.id,
      tipo: 'recuperacao_senha',
      usado: false,
      expiraEm: { gt: new Date() },
      codigoHash: { not: null },
    },
    orderBy: { criadoEm: 'desc' },
  });
  if (!registro) throw erroCodigoRedefinicao();

  const tentativa = await prisma.tokenUsuario.updateMany({
    where: { id: registro.id, usado: false, tentativas: { lt: MAX_TENTATIVAS_CODIGO } },
    data: { tentativas: { increment: 1 } },
  });
  if (tentativa?.count !== 1) throw erroCodigoRedefinicao();

  if (!codigosIguais(codigo, registro.codigoHash)) throw erroCodigoRedefinicao();

  const consumo = await prisma.tokenUsuario.updateMany({ where: { id: registro.id, usado: false }, data: { usado: true } });
  if (consumo?.count !== 1) throw erroCodigoRedefinicao();
  return registro;
}

// Forma e força da nova senha e a presença de (token) ou (email + codigo) já foram checadas
// pelo Joi na rota (/auth/redefinir-senha) — aqui só a validade da credencial importa.
async function redefinirSenha({ token, email, codigo, novaSenha }) {
  const registro = token
    ? await consumirLinkRedefinicao(token)
    : await consumirCodigoRedefinicao(email, codigo);

  const senhaHash = await bcrypt.hash(novaSenha, SALT_ROUNDS);

  await prisma.$transaction([
    prisma.usuario.update({
      where: { id: registro.usuarioId },
      // limiteCodigosZeradoEm: zera os tetos de código de dispositivo (ADR de dispositivos)
      data: { senhaHash, tentativasLoginFalhas: 0, bloqueadoAte: null, limiteCodigosZeradoEm: new Date() },
    }),
    // Revoga sessões existentes por segurança, forçando novo login em todos os dispositivos
    prisma.refreshToken.updateMany({
      where: { usuarioId: registro.usuarioId, revogado: false },
      data: { revogado: true },
    }),
  ]);

  // Sockets de chat já abertos não passam pelo refresh token: caem junto com as sessões.
  desconectarUsuario(registro.usuarioId);
}

// Gera e envia o token de verificação. Chamada tanto pelo registro (usuario.service.js)
// quanto pelo reenvio manual, caso o usuário não tenha recebido/perdido o primeiro email.
async function enviarVerificacaoEmail(usuario) {
  const token = gerarTokenAleatorio();
  const tokenHash = hashearToken(token);
  const expiraEm = new Date(Date.now() + VERIFICACAO_EMAIL_HORAS * 60 * 60 * 1000);

  const baseUrl = (process.env.FRONTEND_URL || origensPermitidas()[0] || 'http://localhost:5173').replace(/\/+$/, '');
  const linkVerificacao = `${baseUrl}/verificar-email?token=${token}&email=${encodeURIComponent(usuario.email)}`;

  // Mesma lógica da recuperação de senha: uma transação só, e o email vira
  // um evento de outbox em vez de enfileirar direto no BullMQ.
  await prisma.$transaction([
    prisma.tokenUsuario.updateMany({
      where: { usuarioId: usuario.id, tipo: 'verificacao_email', usado: false },
      data: { usado: true },
    }),
    prisma.tokenUsuario.create({
      data: { usuarioId: usuario.id, tipo: 'verificacao_email', token: tokenHash, expiraEm },
    }),
    registrarEventoOutbox('email', {
      para: usuario.email,
      assunto: 'Confirme seu email — MóvelCarente',
      html: `
        <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; color: #24302b; line-height: 1.6;">
          <h2 style="color: #1f4d3d; margin-bottom: 16px;">Confirme seu email</h2>
          <p>Olá, <strong>${usuario.primeiroNome}</strong>!</p>
          <p>Obrigado por se cadastrar no MóvelCarente. Para ativar sua conta, basta clicar no botão abaixo:</p>
          <div style="margin: 28px 0; text-align: center;">
            <a href="${linkVerificacao}" style="display: inline-block; background-color: #1f4d3d; color: #ffffff; padding: 12px 28px; text-decoration: none; border-radius: 6px; font-weight: bold; font-size: 16px;">
              Confirmar meu email
            </a>
          </div>
          <p>Ou, se preferir, use o código de verificação abaixo na tela de confirmação:</p>
          <div style="background-color: #f7f4ee; border: 1px solid #e3ddc9; padding: 14px; text-align: center; border-radius: 6px; font-size: 24px; letter-spacing: 4px; font-weight: bold; color: #1f4d3d; margin: 16px 0;">
            ${token}
          </div>
          <p style="margin-top: 20px; font-size: 13px; color: #5b6b62;">
            Este link e código são válidos por ${VERIFICACAO_EMAIL_HORAS} horas.<br>
            Se o botão acima não funcionar, copie e cole o link a seguir no seu navegador:<br>
            <a href="${linkVerificacao}" style="color: #1f4d3d; word-break: break-all;">${linkVerificacao}</a>
          </p>
          <hr style="border: none; border-top: 1px solid #e3ddc9; margin: 24px 0;" />
          <p style="font-size: 12px; color: #8a988e; margin-bottom: 0;">
            Se você não criou uma conta no MóvelCarente, pode ignorar este email com segurança.
          </p>
        </div>
      `,
    }),
  ]);

  // Mesma lógica e o mesmo motivo de segurança da recuperação de senha acima:
  // só sai na resposta com o opt-in explícito de EXPOR_TOKENS_DEV=true.
  if (process.env.EXPOR_TOKENS_DEV === 'true') {
    return { token };
  }
}

async function reenviarVerificacao(email) {
  const usuario = await prisma.usuario.findUnique({ where: { email: normalizarEmail(email) } });

  // Mesma lógica de não revelar existência da conta (evita enumeração), e também
  // não reenvia se já estiver verificado
  if (!usuario || usuario.emailVerificado) return;

  return enviarVerificacaoEmail(usuario);
}

// Presença de token já é garantida pelo Joi na rota (/auth/verificar-email).
async function verificarEmail(token) {
  const tokenHash = hashearToken(token);
  const registro = await prisma.tokenUsuario.findUnique({ where: { token: tokenHash } });

  if (
    !registro ||
    registro.tipo !== 'verificacao_email' ||
    registro.usado ||
    registro.expiraEm < new Date()
  ) {
    throw new ErroAutenticacao('Token inválido ou expirado', 401);
  }

  await prisma.$transaction([
    prisma.usuario.update({
      where: { id: registro.usuarioId },
      data: { emailVerificado: true },
    }),
    prisma.tokenUsuario.update({
      where: { id: registro.id },
      data: { usado: true },
    }),
  ]);
}

module.exports = {
  ErroAutenticacao,
  login,
  confirmarDispositivo,
  renovarAccessToken,
  logout,
  solicitarRecuperacaoSenha,
  redefinirSenha,
  enviarVerificacaoEmail,
  reenviarVerificacao,
  verificarEmail,
};