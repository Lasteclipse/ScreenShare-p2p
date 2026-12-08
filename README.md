# 📺 ScreenShare P2P (StreamaPraMim)

Site para transmitir a tela para os amigos direto do navegador. Você manda o link da sala, cada pessoa entra com um nome e qualquer uma pode clicar em **Compartilhar tela**. Sem cadastro, sem instalar nada.

O vídeo vai **direto de quem transmite para quem assiste** (WebRTC ponto a ponto). O servidor só apresenta as pessoas da sala umas às outras, então roda numa VM bem pequena.

## Recursos

- **Tela com som**: compartilhe uma aba, uma janela ou a tela inteira (no Windows, com o som do PC).
- **Várias pessoas transmitindo ao mesmo tempo**, com layout **Destaque** (uma grande + miniaturas) ou **Grade**.
- **Qualidade escolhida por quem transmite**: Equilibrada (1080p 30fps), Jogos (1080p 60fps, H.264), Nitidez (até 1440p) ou Personalizada (resolução, fps e bitrate).
- **Qualidade escolhida por quem assiste**: cada pessoa pode pedir 1080p, 720p, 480p ou 360p só para ela.
- **Câmera e microfone** separados da tela (funcionam também no celular).
- **Chat da sala** com emojis, guardado só na memória enquanto a sala existe.
- **Sala com senha** (opcional) e **nome da sala** que qualquer pessoa pode mudar.
- **Indicador de qualidade** em cada vídeo (ex.: `1080p · 30 fps · 7,9 Mbps · VP9`) e aviso quando a internet ou o processador está segurando a transmissão.
- **App para Windows** (opcional) que transmite qualquer janela **só com o som dela** (ex.: o jogo, sem o Discord).

## Como funciona

```mermaid
flowchart LR
    A[Quem transmite] -- "vídeo e som (WebRTC, direto)" --> B[Amigo 1]
    A -- "vídeo e som (WebRTC, direto)" --> C[Amigo 2]
    S[(Servidor Node)] -. "apresenta as pessoas (WebSocket)" .- A
    S -. .- B
    S -. .- C
```

- O servidor (`server.js`) entrega a página e troca as mensagens de "apresentação" entre os navegadores. **O vídeo não passa por ele.**
- Quem transmite manda uma cópia para cada pessoa assistindo, usando o upload da própria internet (~3–8 Mbps por pessoa, conforme a qualidade). Com uma internet comum dá para **5 a 8 pessoas assistindo**.
- Para compartilhar a tela o navegador exige **HTTPS** (ou `localhost`). No celular dá para assistir, mas não para transmitir.

## Rodar no seu PC

Precisa do Node 18 ou mais novo.

```bash
npm install
npm start
```

Abra http://localhost:3000 em duas abas para testar.

## Usando

**Som:** ao compartilhar, marque "Compartilhar áudio". Compartilhando uma **aba**, vai só o som dela; compartilhando a **tela inteira** no Windows, vai o som do PC. Compartilhando uma **janela** o navegador não captura som (para isso existe o app para Windows). Quem assiste clica em 🔇 no vídeo para ouvir.

**Assistindo:** passe o mouse no vídeo (ou toque, no celular) para ver os controles: som, volume, qualidade, ⭐ Destacar e ⛶ Tela cheia.

**Atalhos:** `F` tela cheia · `M` som · `↑`/`↓` volume · `H` ocultar a lista de pessoas · `V` microfone · `Enter` chat · duplo clique = tela cheia. Arraste o canto ◢ do vídeo para mudar o tamanho.

Quem assiste fica ~100 ms atrás, uma reserva que absorve oscilações da internet (ajuste em `BUFFER_MS` no `public/app.js`). O áudio vai com redundância (RED): se um pacote se perde, a cópia cobre.

## Hospedar (ex.: VM Ubuntu)

Um servidor pequeno (1 vCPU / 1 GB) é suficiente. Os passos abaixo usam Ubuntu 24.04 e o Caddy para o HTTPS automático.

### 1. Liberar portas

| Porta | Protocolo | Para quê |
|---|---|---|
| 22 | TCP | SSH |
| 80, 443 | TCP | Site (HTTP/HTTPS) |
| 3478 | TCP e UDP | TURN (opcional, passo 5) |
| 49160–49200 | UDP | TURN (opcional, passo 5) |

### 2. Instalar Node e Caddy

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs caddy
```

(Se o `caddy` não estiver no apt, siga https://caddyserver.com/docs/install.)

### 3. Enviar o projeto e ligar o serviço

No seu PC, dentro da pasta do projeto:

```bash
scp -r server.js stats.js package.json package-lock.json public admin deploy ubuntu@IP_DO_SERVIDOR:/tmp/stream
```

No servidor:

```bash
sudo mkdir -p /opt/stream && sudo cp -r /tmp/stream/* /opt/stream && sudo chown -R ubuntu /opt/stream
cd /opt/stream && npm install --omit=dev
sudo cp deploy/stream.service /etc/systemd/system/
sudo nano /etc/systemd/system/stream.service   # troque SEU-DOMINIO em ORIGINS
sudo systemctl enable --now stream
```

### 4. HTTPS com Caddy

Sem domínio próprio, dá para usar o `sslip.io`: o IP `201.54.10.20` vira `201-54-10-20.sslip.io`.

```bash
sudo nano /opt/stream/deploy/Caddyfile   # troque SEU-DOMINIO
sudo cp /opt/stream/deploy/Caddyfile /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

Pronto: abra `https://SEU-DOMINIO` e mande o link da sala para os amigos.

### 5. (Opcional) TURN para redes difíceis

Se alguém entra mas o vídeo nunca aparece, a rede dessa pessoa bloqueia conexão direta. Um TURN na mesma máquina resolve:

```bash
sudo apt install -y coturn
sudo cp /opt/stream/deploy/turnserver.conf /etc/turnserver.conf
sudo nano /etc/turnserver.conf     # segredo, domínio e IPs
sudo systemctl enable --now coturn
sudo systemctl edit --full stream  # descomente TURN_URL e TURN_SECRET (mesmo segredo)
sudo systemctl restart stream
```

Pelo TURN o vídeo passa pelo servidor, então ele gasta banda.

### Atualizar depois

Dentro da pasta do projeto (Git Bash ou terminal Linux/Mac):

```bash
git archive --format=tar HEAD | ssh ubuntu@IP_DO_SERVIDOR "tar -x -C /opt/stream && cd /opt/stream && npm install --omit=dev --silent && sudo systemctl restart stream"
```

## Configurações (variáveis de ambiente)

| Variável | Padrão | O que faz |
|---|---|---|
| `PORT` | 3000 | Porta do servidor |
| `HOST` | 127.0.0.1 | Endereço em que o servidor escuta (o Caddy faz a ponte com a internet) |
| `ORIGINS` | — | Endereço(s) públicos do site, separados por vírgula (ex.: `https://meusite.com`). Protege o WebSocket contra outros sites |
| `MAX_PER_ROOM` | 12 | Máximo de pessoas por sala |
| `TURN_URL` | — | Endereço(s) TURN, separados por vírgula |
| `TURN_SECRET` | — | Segredo do coturn (`static-auth-secret`) |
| `ADMIN_PASSWORD` | — | Liga o painel `/admin` (sem ela, o painel fica desligado) |

Guarde senhas e segredos fora do código, em `/etc/stream.env` (o `stream.service` já lê esse arquivo).

## Painel de administração (opcional)

Com `ADMIN_PASSWORD` definida, `https://SEU-DOMINIO/admin` (usuário `admin`) mostra pessoas online e transmitindo, salas abertas, uso da máquina (processador, memória, disco, rede), pessoas por dia e picos.

As estatísticas ficam em `/opt/stream/data/stats.json` por 90 dias e são anônimas: um id aleatório por navegador, sem IP nem nome. Links com `?ref=origem` (ex.: `?ref=discord`) mostram de onde as pessoas vieram.

## App para Windows (opcional)

A pasta `desktop/` tem um app (Electron) que abre o seu site e transmite qualquer janela **com o som só dela**, usando a captura de áudio por processo do Windows (`desktop/appaudio`, em .NET).

1. Em `desktop/main.js`, troque `https://SEU-DOMINIO` pelo endereço do seu site.
2. Instale o Node 22+ e o .NET 10 SDK.
3. Dentro de `desktop/`: `npm install` e depois `npm run dist`. O instalador sai em `desktop/dist/`.
4. Coloque o `.exe` em `/opt/stream/download/` no servidor. A página `baixar.html` aponta para lá (ajuste o nome do arquivo se mudar a versão).

O instalador não é assinado, então o Windows mostra um aviso do SmartScreen na primeira vez ("Mais informações" → "Executar assim mesmo").

## Estrutura

| Caminho | O que é |
|---|---|
| `server.js` | Servidor: página, salas, chat e sinalização WebRTC |
| `stats.js` | Estatísticas anônimas do painel |
| `public/` | Site (HTML, CSS e o cliente em `app.js`) |
| `admin/` | Página do painel de administração |
| `deploy/` | Caddyfile, serviço do systemd e configuração do TURN |
| `desktop/` | App para Windows (Electron + captador de som por janela) |
