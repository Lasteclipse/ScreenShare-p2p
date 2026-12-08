# 📺 StreamaPraMim

Site simples para transmitir a tela para os amigos. Você manda o link, cada um entra com um nome e qualquer pessoa da sala pode clicar em **Compartilhar tela**. Transmite imagem e som (sem câmera/microfone).

**Som:** ao compartilhar, marque "Compartilhar áudio". Funciona compartilhando uma **aba** (só o som dela) ou a **tela inteira** no Windows (som do PC). Compartilhando uma **janela** o Chrome não captura som. Quem assiste clica em 🔇 **Ativar som** no vídeo.

**Qualidade** (seletor no topo, vale só para a SUA transmissão e pode ser trocado no meio dela):
- **Equilibrada** — 1080p 30fps, VP9, até 8 Mbps. Bom para tudo.
- **Jogos** — 1080p 60fps, H.264 (usa a placa de vídeo), até 12 Mbps. Prioriza fluidez.
- **Nitidez** — até 1440p, VP9, até 10 Mbps. Prioriza texto legível (código, documentos).

Passe o mouse no vídeo para ver a qualidade real (ex.: `1080p · 30 fps · 7,9 Mbps · VP9`). Na sua própria tela aparece um aviso laranja se a sua internet (upload) ou o processador estiver segurando a qualidade. Lembre que cada pessoa assistindo recebe uma cópia: com 4 amigos a 8 Mbps são ~32 Mbps de upload.

Quem assiste fica ~100 ms atrás (reserva que absorve oscilações da internet e evita travadinhas; ajuste em `BUFFER_MS` no `public/app.js`). O áudio vai com redundância (RED): se um pacote se perde, a cópia cobre.

**Assistindo:**
- Com 2 ou mais streams, escolha no topo entre **◧ Destaque** (uma grande + miniaturas; clique numa miniatura ou no nome de quem está AO VIVO para trocar) e **▦ Grade** (todas do mesmo tamanho).
- Passe o mouse no vídeo (ou toque, no celular) para ver os controles: som, volume, ⭐ Destacar e ⛶ Tela cheia. Atalhos: `F` tela cheia, `M` som, duplo clique = tela cheia.
- O nome fica salvo no navegador: da próxima vez você entra direto. Para trocar, clique no ✏️ ao lado do seu nome.

## Como funciona

```
 Quem transmite ──── vídeo direto (WebRTC) ────► Amigos
        │                                          │
        └──────── "apresentação" (WebSocket) ──────┘
                         Servidor Node
```

- O servidor (`server.js`) entrega a página e apresenta as pessoas da sala umas às outras. **O vídeo não passa por ele**, por isso uma VM pequena dá conta.
- Quem transmite manda uma cópia da tela para cada amigo. Isso usa o upload da internet de quem transmite: ~3–4 Mbps por amigo. Com uma internet comum dá para **5 a 8 pessoas assistindo**.
- Para compartilhar tela o navegador exige **HTTPS** (ou `localhost`). No celular dá para assistir, mas não para transmitir.

## Rodar no seu PC

```bash
npm install
npm start
```

Abra http://localhost:3000 em duas abas para testar.

## Subir no Magalu Cloud

### 1. Criar a VM
No console da Magalu Cloud (console.magalu.cloud) → **Máquinas Virtuais** → **Criar**:
- Imagem: **Ubuntu 24.04**
- Tipo: o menor (1 vCPU / 1 GB, ex. `BV1-1-10`) é suficiente
- Marque **IP público**
- Adicione sua chave SSH

### 2. Liberar portas (Grupo de segurança / Security group)
Regras de entrada:

| Porta | Protocolo | Para quê |
|---|---|---|
| 22 | TCP | SSH |
| 80, 443 | TCP | Site (HTTP/HTTPS) |
| 3478 | TCP e UDP | TURN (opcional, passo 6) |
| 49160–49200 | UDP | TURN (opcional, passo 6) |

### 3. Instalar Node e Caddy na VM
```bash
ssh ubuntu@IP_PUBLICO
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs caddy
```
(Se `caddy` não estiver no apt, siga https://caddyserver.com/docs/install#debian-ubuntu-raspbian.)

### 4. Enviar o projeto
No seu PC, dentro da pasta do projeto:
```bash
scp -r server.js package.json public deploy ubuntu@IP_PUBLICO:/tmp/stream
```
Na VM:
```bash
sudo mkdir -p /opt/stream && sudo cp -r /tmp/stream/* /opt/stream && sudo chown -R ubuntu /opt/stream
cd /opt/stream && npm install --omit=dev
sudo cp deploy/stream.service /etc/systemd/system/
sudo nano /etc/systemd/system/stream.service   # troque SEU-DOMINIO em ORIGINS
sudo systemctl enable --now stream
```

### 5. HTTPS com Caddy
Sem domínio próprio, use `IP-COM-TRACOS.sslip.io` (ex.: IP `201.54.10.20` → `201-54-10-20.sslip.io`).
```bash
sudo nano /opt/stream/deploy/Caddyfile   # troque SEU-DOMINIO
sudo cp /opt/stream/deploy/Caddyfile /etc/caddy/Caddyfile
sudo systemctl reload caddy
```
Pronto: `https://201-54-10-20.sslip.io` → manda o link da sala para os amigos.

### 6. (Opcional) TURN para redes difíceis
Se algum amigo entra mas nunca aparece o vídeo, a rede dele bloqueia conexão direta. Resolva com um TURN na mesma VM:
```bash
sudo apt install -y coturn
sudo cp /opt/stream/deploy/turnserver.conf /etc/turnserver.conf
sudo nano /etc/turnserver.conf     # segredo, domínio, IPs (ip -4 addr mostra o privado)
sudo systemctl enable --now coturn
sudo systemctl edit --full stream  # descomente TURN_URL e TURN_SECRET (mesmo segredo)
sudo systemctl restart stream
```
Atenção: pelo TURN o vídeo passa pela VM, então gasta banda dela.

### Atualizar depois
Faça commit das mudanças e, dentro da pasta do projeto (Git Bash), rode:
```bash
git archive --format=tar HEAD | ssh ubuntu@IP_PUBLICO "tar -x -C /opt/stream && cd /opt/stream && npm install --omit=dev --silent && sudo systemctl restart stream"
```

## Configurações (variáveis de ambiente)
| Variável | Padrão | O que faz |
|---|---|---|
| `PORT` | 3000 | Porta do servidor |
| `ORIGINS` | — | Endereço(s) públicos do site, separados por vírgula (ex.: `https://meusite.com`). Protege o WebSocket contra outros sites |
| `ADMIN_PASSWORD` | — | Liga o painel `/admin` (sem ela, o painel fica desligado) |
| `MAX_PER_ROOM` | 12 | Máximo de pessoas por sala |
| `TURN_URL` | — | Endereço(s) TURN, separados por vírgula |
| `TURN_SECRET` | — | Segredo do coturn (`static-auth-secret`) |

## Painel de administração
Opcional: **https://SEU-DOMINIO/admin** (usuário: `admin`, senha: a `ADMIN_PASSWORD`). Desligado se `ADMIN_PASSWORD` não estiver definida.

Mostra: pessoas online e transmitindo agora, salas abertas (quem está em cada uma), processador/memória/disco/rede da máquina, pessoas por dia (novas × voltaram), picos e **de onde vieram**.

- Guarde a senha no servidor em `/etc/stream.env` (`ADMIN_PASSWORD=...`). Para trocar: edite esse arquivo e rode `sudo systemctl restart stream`.
- Estatísticas ficam em `/opt/stream/data/stats.json` (últimos 90 dias). São anônimas: um id aleatório por navegador, sem IP nem nome.

## Medir divulgação (?ref=)
Use links com origem: `https://SEU-DOMINIO/?ref=insta`, `?ref=tiktok`, `?ref=discord`…
A origem é guardada na primeira visita e some do endereço logo em seguida, então quem recebe o link da sala depois não é contado como vindo do Instagram.

## Câmera
Botão **📷 Câmera** no topo: liga a câmera **com microfone**, separada da tela. Dá para usar as duas ao mesmo tempo (ex.: jogo + rosto) — cada uma aparece como um vídeo, com volume próprio.
- Funciona **também no celular** (que não consegue transmitir a tela).
- No seu vídeo de câmera: **🎤** liga/desliga o microfone e **🔄 Trocar câmera** alterna frente/traseira (celular) ou entre webcams (PC), sem reconectar.
- Sua câmera da frente aparece espelhada só para você; os outros veem normal.
- Câmera usa ~1,5 Mbps por pessoa assistindo (bem menos que a tela).

## App para Windows (opcional)
A pasta `desktop/` tem um app (Electron) que transmite qualquer janela **com o som só dela** (ex.: só o jogo, sem Discord). Para gerar o seu instalador:
1. Em `desktop/main.js`, troque `https://SEU-DOMINIO` pelo endereço do seu site.
2. Instale Node 22+ e o .NET 10 SDK (o captador de som por janela é um programa .NET em `desktop/appaudio`).
3. Dentro de `desktop`: `npm install` e `npm run dist`. O instalador sai em `desktop/dist`.
4. Coloque o .exe em `/opt/stream/download/` no servidor (a página `baixar.html` aponta para lá; ajuste o nome do arquivo se mudar a versão).

O instalador não é assinado, então o Windows mostra um aviso do SmartScreen na primeira vez.
