import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import Form from 'react-bootstrap/Form';
import Button from 'react-bootstrap/Button';
import Spinner from 'react-bootstrap/Spinner';
import Alert from 'react-bootstrap/Alert';
import AuthLayout from './AuthLayout';
import { authService } from '../../services/auth.service';
import { mensagemDeErro } from '../../services/api';

// O e-mail de recuperação traz um link `/redefinir-senha#token=...`. O token fica no
// FRAGMENTO (#), não na query (?): o navegador não envia o fragmento ao servidor, então ele
// não aparece em log de acesso nem no Referer. Lemos uma vez e limpamos da barra de endereço.
function tokenDoLink(hash) {
  return new URLSearchParams(hash.replace(/^#/, '')).get('token') || '';
}

export default function RedefinirSenha() {
  const navigate = useNavigate();
  const localizacao = useLocation();

  // Duas formas de provar que o e-mail é seu (o backend aceita uma OU outra, e usar uma
  // invalida a outra): o link (token longo, sem digitar nada) ou o código de 6 dígitos,
  // que exige o e-mail junto. O EsqueciSenha manda o e-mail pelo state da rota.
  const [tokenLink] = useState(() => tokenDoLink(localizacao.hash));
  const [email, setEmail] = useState(localizacao.state?.email || '');
  const [codigo, setCodigo] = useState('');
  const [novaSenha, setNovaSenha] = useState('');
  const [confirmarSenha, setConfirmarSenha] = useState('');
  const [enviando, setEnviando] = useState(false);
  const [erro, setErro] = useState('');
  const [sucesso, setSucesso] = useState(false);

  useEffect(() => {
    if (localizacao.hash) {
      navigate(
        { pathname: localizacao.pathname, search: localizacao.search },
        { replace: true, state: localizacao.state }
      );
    }
  }, [localizacao, navigate]);

  async function enviar(evento) {
    evento.preventDefault();
    setErro('');

    if (novaSenha !== confirmarSenha) {
      setErro('As senhas não coincidem.');
      return;
    }

    setEnviando(true);
    try {
      await authService.redefinirSenha({ token: tokenLink, email, codigo, novaSenha });
      setSucesso(true);
    } catch (err) {
      setErro(mensagemDeErro(err));
    } finally {
      setEnviando(false);
    }
  }

  if (sucesso) {
    return (
      <AuthLayout titulo="Senha redefinida!" subtitulo="Já pode entrar com a nova senha.">
        <Alert variant="success" className="d-flex align-items-center gap-2">
          <i className="bi bi-check-circle-fill fs-5" />
          <span>Tudo certo — sua senha foi alterada.</span>
        </Alert>
        <Button variant="primary" className="w-100 mt-2" onClick={() => navigate('/entrar', { replace: true })}>
          Ir para o login
        </Button>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout
      titulo="Redefinir senha"
      subtitulo={tokenLink ? 'Link confirmado. Escolha a nova senha.' : 'Digite o código de 6 dígitos que enviamos por email e escolha a nova senha.'}
    >
      {erro && <Alert variant="danger">{erro}</Alert>}
      <Form onSubmit={enviar}>
        {!tokenLink && (
          <>
            <Form.Group className="mb-3" controlId="email-recuperacao">
              <Form.Label>Email</Form.Label>
              <Form.Control type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus={!email} />
            </Form.Group>
            <Form.Group className="mb-3" controlId="codigo-recuperacao">
              <Form.Label>Código de recuperação</Form.Label>
              <Form.Control
                value={codigo}
                onChange={(e) => setCodigo(e.target.value.replace(/\D/g, '').slice(0, 6))}
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="000000"
                pattern="\d{6}"
                required
                autoFocus={Boolean(email)}
              />
              <Form.Text>Vale por 30 minutos e tem 3 tentativas. Prefere o link? Use o botão do email.</Form.Text>
            </Form.Group>
          </>
        )}
        <Form.Group className="mb-3">
          <Form.Label>Nova senha</Form.Label>
          <Form.Control type="password" value={novaSenha} onChange={(e) => setNovaSenha(e.target.value)} required autoFocus={Boolean(tokenLink)} />
          <Form.Text>Mínimo 8 caracteres, com maiúscula, minúscula, número e caractere especial.</Form.Text>
        </Form.Group>
        <Form.Group className="mb-3">
          <Form.Label>Confirmar nova senha</Form.Label>
          <Form.Control
            type="password"
            value={confirmarSenha}
            onChange={(e) => setConfirmarSenha(e.target.value)}
            isInvalid={confirmarSenha.length > 0 && confirmarSenha !== novaSenha}
            required
          />
          <Form.Control.Feedback type="invalid">As senhas não coincidem.</Form.Control.Feedback>
        </Form.Group>
        <Button type="submit" variant="primary" className="w-100 mt-2" disabled={enviando}>
          {enviando && <Spinner animation="border" size="sm" className="me-2" />}
          Redefinir senha
        </Button>
      </Form>
      <p className="text-center mt-4 mb-0 small text-secondary">
        Não recebeu o email ou deu erro? <Link to="/esqueci-senha">Pedir de novo</Link>
        <br />
        <Link to="/entrar">Voltar para o login</Link>
      </p>
    </AuthLayout>
  );
}
