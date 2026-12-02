import { Link } from "react-router-dom";
import "../styles/Rodape.css";

export default function Rodape() {
  const anoAtual = new Date().getFullYear();

  return (
    <footer className="rodape">
      <div className="container rodape-grade">
        <div className="rodape-marca">
          <img src="/khrawk.svg" alt="" aria-hidden="true" />
          <p>
            Khrawk Labs — software house. Projetamos, desenvolvemos e mantemos
            software em produção.
          </p>
        </div>

        <nav className="rodape-coluna" aria-label="Navegação do rodapé">
          <p className="rotulo">Navegar</p>
          <a href="/#servicos">Serviços</a>
          <a href="/#produtos">Produtos</a>
          <a href="/#metodo">Como funciona</a>
          <a href="/#contato">Contato</a>
          <Link to="/khrawk">KHRAWK Conteúdos</Link>
        </nav>

        <nav className="rodape-coluna" aria-label="Projetos">
          <p className="rotulo">Projetos</p>
          <Link to="/projetos/velo">Velo</Link>
          <Link to="/projetos/sos-maringa">SOS Maringá</Link>
          <a href="https://bertalhajoias.pages.dev/" target="_blank" rel="noreferrer">Bertalha Semijoias</a>
        </nav>

        <div className="rodape-coluna">
          <p className="rotulo">Contato</p>
          <a href="mailto:khrawklabs@outlook.com">khrawklabs@outlook.com</a>
          <a href="tel:+5544999035478">+55 (44) 99903-5478</a>
          <a href="https://wa.me/5544999035478" target="_blank" rel="noreferrer">
            WhatsApp
          </a>
        </div>
      </div>

      <div className="container rodape-base">
        <span>© {anoAtual} Khrawk Labs</span>
        <span>Maringá · Paraná · Brasil</span>
      </div>
    </footer>
  );
}
