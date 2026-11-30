// Campo de senha com o "olhinho" para mostrar/ocultar o que foi digitado.
// Usado em todas as telas que pedem senha (login, cadastro, troca e
// redefinição de senha, perfil). Aceita as mesmas props de um <input>,
// exceto `type`, que o próprio componente controla.
import { useState, type InputHTMLAttributes } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import './CampoSenha.css';

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>;

export default function CampoSenha({ className, ...props }: Props) {
  const [visivel, setVisivel] = useState(false);
  const rotulo = visivel ? 'Ocultar senha' : 'Mostrar senha';
  return (
    <span className="campo-senha">
      <input
        {...props}
        className={['campo-senha-input', className].filter(Boolean).join(' ')}
        type={visivel ? 'text' : 'password'}
      />
      <button
        type="button"
        className="campo-senha-olho"
        onClick={() => setVisivel((v) => !v)}
        // Mantém o foco no campo ao clicar no olho.
        onMouseDown={(e) => e.preventDefault()}
        aria-label={rotulo}
        aria-pressed={visivel}
        title={rotulo}
      >
        {visivel ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}
      </button>
    </span>
  );
}
