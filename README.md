# ♥ Blind Date — site de relacionamento com ligação automática aleatória

Um site de relacionamento completo (estilo Tinder) com uma função exclusiva: **Conexão Aleatória AO VIVO**. Você entra numa fila e o sistema te liga automaticamente a outra pessoa online, com bate-papo anônimo, contador de tempo, vídeo e match mútuo.

## ✨ Funcionalidades

- **Descobrir**: cards com swipe (arrastar ou botões), curtir, passar e super like; match quando as duas pessoas curtem.
- **⚡ Conexão Aleatória (a função única)**:
  - ligação automática com qualquer pessoa online na fila;
  - filtros de gênero e idade, com ampliação automática da busca após 30s;
  - identidade escondida (modo anônimo) até as duas pessoas decidirem;
  - bate-papo em tempo real, indicador de "digitando" e timer de 8 minutos;
  - **chamada de voz/vídeo** via WebRTC dentro da conexão;
  - botão **Dar match**: se os dois clicarem, viram match permanente;
  - pular para a próxima pessoa ou sair quando quiser;
  - **se não houver ninguém na fila**, após 10 segundos o sistema conecta você a um perfil de teste ("Luna demo") que conversa automaticamente — assim dá para testar sozinho(a). Para conexões reais, abra duas contas em dispositivos diferentes.
- **Conversas**: chat em tempo real com seus matches, status online e notificações.
- **Perfil**: foto (upload com redimensionamento ou URL), bio, interesses e preferências.
- **Segurança básica**: senha com scrypt + salt, sessão em cookie HttpOnly, limites de tamanho, SQL parametrizado e rate limit nas rotas de login/cadastro.

## 🚀 Rodar localmente

Requer **Node.js 22+** (usa o módulo nativo `node:sqlite`, sem dependências de compilação).

```bash
cd conecta
npm install
npm start
```

Abra **http://localhost:3000**. Crie duas contas em abas/janelas diferentes para testar a Conexão Aleatória.

Variáveis de ambiente opcionais:
- `PORT` (padrão `3000`)
- `DATA_DIR` (pasta do arquivo SQLite; padrão `./data`)

## 🌐 Hospedagem gratuita (onde publicar)

Este projeto é um **servidor Node com WebSocket (Socket.IO)**, então precisa de hospedagem com processo contínuo — **não** funciona em Vercel/Netlify serverless puro.

### 🥇 Recomendado para começar: Render (grátis, sem cartão)

O free tier do Render tem 750 horas/mês, 512 MB RAM, suporte a WebSockets e HTTPS automático. O site dorme após 15 min sem acesso e leva ~1 min para acordar na primeira visita.

**Opção A — Blueprint (mais rápido):**
1. Crie um repositório no GitHub e envie esta pasta:
   ```bash
   git init
   git add .
   git commit -m "Conecta"
   git remote add origin https://github.com/SEU-USUARIO/conecta.git
   git push -u origin main
   ```
2. Acesse https://dashboard.render.com → **New + → Blueprint** → selecione o repositório.
3. O arquivo `render.yaml` já configura tudo. Clique em **Apply** e pronto.
4. A URL será algo como `https://conecta.onrender.com`.

**Opção B — Manual:**
1. **New + → Web Service** → conecte o repositório.
2. Runtime: **Node**; Build command: `npm install`; Start command: `npm start`.
3. Plano: **Free**. Adicione `NODE_ENV=production`. Clique em **Create Web Service**.

> ⚠️ No plano free do Render o disco é efêmero: o banco `data/conecta.sqlite` some quando o serviço reinicia ou é redeployado. Para um site com usuários reais, use um disco persistente (plano pago) ou migre para PostgreSQL.

### 🥈 Melhor para um site "de verdade": Oracle Cloud Always Free (VM 24/7)

É a opção mais próxima de um servidor gratuito real: 2 OCPUs ARM + 12 GB RAM (ou 2 VMs AMD de 1 GB), 200 GB de storage e 10 TB de tráfego/mês, sem dormir. Exige cadastro com cartão para verificação (não há cobrança dentro do limite free; a disponibilidade de capacidade ARM varia por região).

```bash
# na VM Ubuntu (abre portas 80/443 no security list da OCI)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs git
git clone https://github.com/SEU-USUARIO/conecta.git
cd conecta && npm ci
PORT=80 npm start   # use pm2 ou systemd para manter rodando
sudo npm i -g pm2 && pm2 start server.js --name conecta && pm2 startup
```

Aponte um domínio para o IP público e use Certbot para HTTPS.

### Outras opções gratuitas (2026)

| Plataforma | Situação | Observação |
|---|---|---|
| **Railway** | Teste de 30 dias com US$ 5, depois ~US$ 1/mês de crédito | Socket.IO funciona; bom DX, mas não é 100% gratuito a longo prazo |
| **Zeabur** | Plano Free US$ 0, sem cartão | Serviços dormem quando ociosos; compute é externo/consumo |
| **SnapDeploy** | 4 containers, 100 container-horas/mês | Dorme após 15 min, aceita Dockerfile |
| **Back4App Containers** | 1 container de 256 MB | Limite de ~60 min por deploy no free |
| **Koyeb / Fly.io** | Não têm plano free para contas novas | Exigem cartão desde 2024/2026 |
| **Heroku** | Fim dos dynos gratuitos desde 2022 | — |
| **Vercel / Netlify** | Ótimos para frontend estático | Não servem para Socket.IO com conexão persistente |

Fontes: [Render free tier docs](https://render.com/docs/free), [state of free hosting 2026](https://snapdeploy.dev/state-of-free-hosting), [Oracle Always Free](https://www.oracle.com/cloud/free/).

## 🔑 Ativar login com Gmail / Google

1. Acesse https://console.cloud.google.com/apis/credentials → **Criar credenciais → ID do cliente OAuth**.
2. Tipo: **Aplicativo da Web**. Nome: `Blind Date` (se você já criou como `Conecta`, pode manter).
3. Em **URIs de redirecionamento autorizados**, adicione:
   - local: `http://localhost:3000/auth/google/callback`
   - produção (Render): `https://conecta.onrender.com/auth/google/callback` (troque pelo seu domínio)
4. Copie o **Client ID** e o **Client Secret**.
5. Localmente, copie `.env.example` para `.env` e preencha:
   ```bash
   cp .env.example .env
   # edite .env com seu Client ID e Client Secret
   npm start
   ```
6. No Render: **Environment → Add Environment Variable** com as mesmas chaves. Se usar o Blueprint, os campos `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` e `PUBLIC_URL` aparecem para preenchimento (`sync: false`). Defina `PUBLIC_URL` como a URL completa do site (ex.: `https://conecta.onrender.com`).

O botão **Continuar com Google** aparece na tela de entrada. Contas novas são criadas automaticamente com o e-mail do Gmail e levam ao perfil para completar idade, cidade e bio. Contas já existentes com o mesmo e-mail são vinculadas.

> O fluxo OAuth foi testado de ponta a ponta com um provedor simulado. Para usar de verdade, basta inserir as credenciais reais do seu projeto Google.

### Erro "Queremos confirmar que é realmente você..." do Google

Isso é uma barreira de segurança do **Google**, não do site. Normalmente acontece quando o app OAuth está novo/em teste ou quando o acesso vem de dispositivo/rede desconhecida. Resolva assim:

1. **Adicione seu Gmail como usuário de teste:** Google Cloud Console → **OAuth consent screen** → em *Testing*, clique em **+ Add users** e adicione o e-mail que você está usando.
2. **Ou publique o app:** em *OAuth consent screen*, mude **Publishing status** de `Testing` para `In Production`. Como pedimos só `openid, email, profile`, não é necessária verificação avançada.
3. **Confira o redirect URI:** ele precisa ser idêntico ao cadastrado, inclusive barra final e protocolo (`http` local / `https` em produção).
4. **Tente num dispositivo/navegador onde você já esteja logado no Google**, em uma rede conhecida (evite VPN/mobile dados) e sem janela anônima.
5. Se mudou as credenciais, reinicie o servidor para recarregar as variáveis de ambiente.

## 🔧 Notas para produção

- Troque o SQLite por PostgreSQL (com disco persistente) antes de ter usuários reais.
- Adicione verificação de e-mail, recuperação de senha, moderação/denúncia e bloqueio de usuários.
- Use um TURN server (ex.: coturn) além do STUN do Google para chamadas WebRTC em redes restritas.
- Ajuste a política de cookies (`secure`) e configure HTTPS no proxy.

## 📁 Estrutura

```
conecta/
├── server.js            # API REST + Socket.IO + SQLite
├── public/
│   ├── index.html       # landing + todas as telas
│   ├── styles.css       # design responsive
│   └── app.js           # swipes, chat, fila aleatória, WebRTC
├── render.yaml          # deploy gratuito no Render
├── Procfile             # deploy em plataformas estilo Heroku
└── package.json
```
