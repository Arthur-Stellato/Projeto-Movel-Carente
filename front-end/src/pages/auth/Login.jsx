import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import Form from 'react-bootstrap/Form';
import Button from 'react-bootstrap/Button';
import Spinner from 'react-bootstrap/Spinner';
import Alert from 'react-bootstrap/Alert';
import AuthLayout from './AuthLayout';
import { useAuth } from '../../context/AuthContext';
import { authService } from '../../services/auth.service';
import { mensagemDeErro } from '../../services/api';

export default function Login() {
  const { login, confirmarDispositivo } = useAuth();
  const navigate = useNavigate();
  const localizacao = useLocation();
  const destino = localizacao.state?.de?.pathname || '/painel';

  const [email, setEmail] = useState('');
  const [senha, setSenha] = useState('');
  const [entrando, setEntrando] = useState(false);
  const [erro, setErro] = useState('');
  const [emailNaoVerificado, setEmailNaoVerificado] = useState(false);
  const [reenviando, setReenviando] = useState(false);
  const [reenviado, setReenviado] = useState(false);
  // Aparelho novo: depois da senha correta o backend responde 403 e manda um código
  // de 6 dígitos por e-mail; a tela troca pro passo de digitá-lo.
  const [etapaCodigo, setEtapaCodigo] = useState(false);
  const [codigo, setCodigo] = useState('');
  const [confirmando, setConfirmando] = useState(false);
  const [codigoReenviado, setCodigoReenviado] = useState(false);

  // `evento` é opcional: "Reenviar código" chama sem evento, repetindo o login com
  // o mesmo e-mail/senha (é assim que o backend manda um código novo; vale o mais recente).
  async function enviar(evento, reenvio = false) {
    evento?.preventDefault();
    setErro('');
    setEmailNaoVerificado(false);
    setReenviado(false);
    setEntrando(true);
    try {
      await login(email, senha);
      navigate(destino, { replace: true });
    } catch (err) {
      // O backend manda um `codigo` nesses casos específicos — checar por ele em
      // vez de comparar o texto da mensagem, que pode mudar sem quebrar o front.
      const codigoErro = err.response?.data?.codigo;
      if (codigoErro === 'DISPOSITIVO_NAO_CONFIRMADO') {
        setEtapaCodigo(true);
        setCodigo('');
        setCodigoReenviado(reenvio);
      } else {
        if (codigoErro === 'EMAIL_NAO_VERIFICADO') setEmailNaoVerificado(true);
        setErro(mensagemDeErro(err));
      }
    } finally {
      setEntrando(false);
    }
  }

  async function confirmar(evento) {
    evento.preventDefault();
    setErro('');
    setConfirmando(true);
    try {
      await confirmarDispositivo(email, codigo);
      navigate(destino, { replace: true });
    } catch (err) {
      setErro(mensagemDeErro(err));
    } finally {
      setConfirmando(false);
    }
  }

  function voltarParaSenha() {
    setEtapaCodigo(false);
    setCodigo('');
    setSenha('');
    setErro('');
  }

  async function reenviarVerificacao() {
    setReenviando(true);
    try {
      await authService.reenviarVerificacao(email);
      setReenviado(true);
    } catch (err) {
      setErro(mensagemDeErro(err));
    } finally {
      setReenviando(false);
    }
  }

  if (etapaCodigo) {
    return (
      <AuthLayout titulo="Confirme este dispositivo" subtitulo={`Enviamos um código de 6 dígitos para ${email}.`}>
        {erro && <Alert variant="danger">{erro}</Alert>}
        {codigoReenviado && !erro && (
          <Alert variant="success">
            <i className="bi bi-envelope-check me-1" /> Novo código enviado — vale só o mais recente.
          </Alert>
        )}
        <Form onSubmit={confirmar}>
          <Form.Group className="mb-3" controlId="codigo-confirmacao">
            <Form.Label>Código de confirmação</Form.Label>
            <Form.Control
              value={codigo}
              onChange={(e) => setCodigo(e.target.value.replace(/\D/g, '').slice(0, 6))}
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="000000"
              pattern="\d{6}"
              required
              autoFocus
            />
            <Form.Text>
              Vale por 15 minutos e tem 3 tentativas. Depois de confirmar, este aparelho fica salvo como
              confiável (dá pra removê-lo depois em Meu perfil).
            </Form.Text>
          </Form.Group>
          <Button type="submit" variant="primary" className="w-100 mb-2" disabled={confirmando || codigo.length !== 6}>
            {confirmando && <Spinner animation="border" size="sm" className="me-2" />}
            Confirmar e entrar
          </Button>
          <Button type="button" variant="link" className="w-100" onClick={() => enviar(null, true)} disabled={entrando}>
            {entrando && <Spinner animation="border" size="sm" className="me-2" />}
            Reenviar código
          </Button>
        </Form>
        <p className="text-center mt-3 mb-0 small text-secondary">
          <Button type="button" variant="link" size="sm" className="p-0" onClick={voltarParaSenha}>
            Voltar
          </Button>
        </p>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout titulo="Bem-vindo de volta" subtitulo="Entre para doar ou pedir itens para sua casa.">
      {erro && (
        <Alert variant="danger">
          {erro}
          {emailNaoVerificado && !reenviado && (
            <div className="mt-2">
              <Button variant="outline-danger" size="sm" onClick={reenviarVerificacao} disabled={reenviando}>
                {reenviando && <Spinner animation="border" size="sm" className="me-2" />}
                Reenviar link de verificação
              </Button>
            </div>
          )}
          {reenviado && (
            <div className="mt-2 small">
              <i className="bi bi-envelope-check me-1" /> Link reenviado — confira sua caixa de entrada.
            </div>
          )}
        </Alert>
      )}
      <Form onSubmit={enviar}>
        <Form.Group className="mb-3">
          <Form.Label>Email</Form.Label>
          <Form.Control type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
        </Form.Group>
        <Form.Group className="mb-3">
          <Form.Label>Senha</Form.Label>
          <Form.Control type="password" value={senha} onChange={(e) => setSenha(e.target.value)} required />
          <div className="text-end mt-1">
            <Link to="/esqueci-senha" className="small">Esqueceu sua senha?</Link>
          </div>
        </Form.Group>
        <Button type="submit" variant="primary" className="w-100 mt-2" disabled={entrando}>
          {entrando && <Spinner animation="border" size="sm" className="me-2" />}
          Entrar
        </Button>
      </Form>
      <p className="text-center mt-4 mb-0 small text-secondary">
        Ainda não tem conta? <Link to="/registrar">Cadastre-se</Link>
      </p>
    </AuthLayout>
  );
}
