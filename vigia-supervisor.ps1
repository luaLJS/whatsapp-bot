# Vigia do sistema de WhatsApp.
#
# Por que existe: se o supervisor morrer no meio do dia, nada o levanta. Em
# 10/08/2026 ele parou depois das 15h e ficou 18 horas fora do ar com o PC
# ligado. Em 14/08/2026 a maquina foi desligada as 10:41 e nada voltou sozinho.
#
# O que mudou nesta versao (Etapa 1):
#  - pergunta "a escuta esta VIVA?" pelo batimento, e nao "existe um processo?".
#    Uma escuta com o processo de pe e a conexao caida passava por saudavel;
#  - respeita a INTENCAO: se a Luana desligou de proposito, o vigia nao religa;
#  - respeita o BLOQUEIO: quando o supervisor parou de religar porque a sessao
#    do WhatsApp morreu, insistir nao resolve e so gera barulho;
#  - nao mexe em nada durante a rodada do motor (ele derruba a escuta de
#    proposito e a devolve no fim);
#  - carencia e teto diario de acoes, contra o carrossel de 26 reinicios;
#  - PARAR-TUDO.flag: freio de mao para ela parar tudo sem abrir o Agendador.
#
# Quando esta tudo certo, ele nao faz nada e nao escreve nada: silencio e o
# normal.

$ErrorActionPreference = "Stop"

$PASTA_BOT = "C:\Users\ljsen\DEV RECEITECH\whatsapp-bot"
# Fica ao lado do codigo, e nao no AppData, de proposito: a tarefa do Windows
# roda em modo "com ela deslogada" e nesse contexto o AppData do usuario NAO e
# o mesmo. Arquivo criado por ela la fica invisivel para o supervisor, e a
# caixa de respostas parou de funcionar por causa disso em 18/08/2026.
$PASTA_TROCA = Join-Path $PASTA_BOT "dados"
$VBS = Join-Path $PASTA_BOT "iniciar-supervisor.vbs"
$LOG = Join-Path $PASTA_TROCA "vigia-supervisor.log"
$BATIMENTO = Join-Path $PASTA_TROCA "batimento.json"
$INTENCAO = Join-Path $PASTA_BOT "intencao-escuta.json"
$FREIO = Join-Path $PASTA_BOT "PARAR-TUDO.flag"
$MEMORIA = Join-Path $PASTA_TROCA "vigia-memoria.json"
$PASTA_AVISOS = Join-Path $PASTA_TROCA "avisos"
$TAREFA_SUPERVISOR = "Receitech - supervisor"

# Batimento mais velho que isto = escuta morta. O bot assina a cada 30s.
$LIMITE_BATIMENTO_S = 180
# Depois de agir, o vigia espera antes de agir de novo: e o que impede o
# carrossel de reinicios.
$CARENCIA_MIN = 15
# Teto de acoes na escuta por dia. Subir o supervisor nao conta (e barato e nao
# manda mensagem para ninguem).
$TETO_ACOES_DIA = 4

function Anotar($texto) {
    try {
        if (-not (Test-Path $PASTA_TROCA)) {
            New-Item -ItemType Directory -Force $PASTA_TROCA | Out-Null
        }
        Add-Content -Path $LOG -Value "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $texto" -Encoding utf8
    } catch {}
}

function LerEnv {
    $mapa = @{}
    try {
        foreach ($linha in Get-Content (Join-Path $PASTA_BOT ".env") -ErrorAction Stop) {
            $m = [regex]::Match($linha, '^\s*([A-Z0-9_]+)\s*=\s*(.*)$')
            if ($m.Success) { $mapa[$m.Groups[1].Value] = $m.Groups[2].Value.Trim() }
        }
    } catch {
        Anotar "nao consegui ler o .env: $($_.Exception.Message)"
    }
    return $mapa
}

$ENV_MAPA = LerEnv

# Aviso no celular. Se o ntfy nao aceitar, o aviso NAO se perde: fica um arquivo
# na fila em disco, que o supervisor drena depois. Aviso perdido foi o que a
# deixou 5h30 no escuro em 14/08.
function Avisar($titulo, $texto, $prioridade) {
    $topico = $ENV_MAPA["NTFY_TOPIC"]
    if (-not $topico) { return }

    $servidor = $ENV_MAPA["NTFY_SERVER"]
    if (-not $servidor) { $servidor = "https://ntfy.sh" }

    $corpo = @{
        topic = $topico
        title = $titulo
        message = $texto
        priority = $prioridade
    } | ConvertTo-Json -Compress

    try {
        Invoke-RestMethod -Method Post -Uri "$servidor/" -Body $corpo `
            -ContentType "application/json" -TimeoutSec 15 | Out-Null
        return
    } catch {
        Anotar "ntfy nao aceitou ($($_.Exception.Message)); deixando na fila"
    }

    try {
        if (-not (Test-Path $PASTA_AVISOS)) {
            New-Item -ItemType Directory -Force $PASTA_AVISOS | Out-Null
        }
        $nome = "vigia-{0}-{1}.json" -f (Get-Date -Format "yyyyMMdd-HHmmss"), (Get-Random -Maximum 9999)
        Set-Content -Path (Join-Path $PASTA_AVISOS $nome) -Value $corpo -Encoding utf8
    } catch {
        Anotar "nao consegui nem deixar na fila: $($_.Exception.Message)"
    }
}

# Idade em segundos de um horario ISO. Usa datetimeoffset de proposito: o
# batimento vem com Z e a maquina esta em -03:00. Com [datetime] a conta daria
# 3 horas a menos e o batimento pareceria fresco para sempre.
function IdadeEmSegundos($iso) {
    if (-not $iso) { return $null }
    try {
        $quando = [datetimeoffset]::Parse($iso)
        return [int]([datetimeoffset]::Now - $quando).TotalSeconds
    } catch {
        return $null
    }
}

function LerJson($caminho) {
    try {
        if (-not (Test-Path $caminho)) { return $null }
        return Get-Content $caminho -Raw -ErrorAction Stop | ConvertFrom-Json
    } catch {
        return $null
    }
}

function LerMemoria {
    $m = LerJson $MEMORIA
    if (-not $m) { return @{ dia = ""; acoes = 0; ultimaAcaoEm = $null } }
    return @{
        dia = [string]$m.dia
        acoes = [int]$m.acoes
        ultimaAcaoEm = $m.ultimaAcaoEm
    }
}

function GravarMemoria($mem) {
    try {
        ($mem | ConvertTo-Json -Compress) | Set-Content -Path $MEMORIA -Encoding utf8
    } catch {
        Anotar "nao consegui gravar a memoria: $($_.Exception.Message)"
    }
}

# Fala HTTP direto com o supervisor, com o token no cabecalho (nunca na linha de
# comando). Desfaz a dependencia do node e do tools/sup.js.
function ChamarSupervisor($rota, $metodo, $segundos) {
    $bind = $ENV_MAPA["SUPERVISOR_BIND"]
    if (-not $bind) { $bind = "127.0.0.1" }
    $porta = $ENV_MAPA["SUPERVISOR_PORT"]
    if (-not $porta) { $porta = "8790" }

    try {
        return Invoke-RestMethod -Method $metodo -Uri "http://${bind}:${porta}/$rota" `
            -Headers @{ "X-Token" = $ENV_MAPA["SUPERVISOR_TOKEN"] } -TimeoutSec $segundos
    } catch {
        Anotar "$metodo /$rota falhou: $($_.Exception.Message)"
        return $null
    }
}

function ProcessoSupervisorExiste {
    $p = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
         Where-Object { $_.CommandLine -like "*whatsapp-bot\supervisor.js*" }
    return [bool]$p
}

function SubirSupervisor {
    # Com a tarefa registrada, ela e a dona do processo: pedir para o Agendador
    # evita dois donos. Sem a tarefa, cai no .vbs, que e o jeito de hoje.
    try {
        $tarefa = Get-ScheduledTask -TaskName $TAREFA_SUPERVISOR -ErrorAction Stop
        if ($tarefa) {
            Start-ScheduledTask -TaskName $TAREFA_SUPERVISOR
            Anotar "pedi ao Agendador para subir o supervisor"
            return $true
        }
    } catch {
        # Tarefa ainda nao existe: segue para o .vbs.
    }

    try {
        & "C:\Windows\System32\wscript.exe" $VBS
        Anotar "subi o supervisor pelo iniciar-supervisor.vbs"
        return $true
    } catch {
        Anotar "falha ao subir o supervisor: $($_.Exception.Message)"
        return $false
    }
}

# ------------------------------------------------------------------ checagem

# Freio de mao. Com o vigia rodando mesmo deslogada e o supervisor religando sem
# limite, ela precisa de um jeito simples de parar tudo.
if (Test-Path $FREIO) {
    $memFreio = LerMemoria
    $horas = IdadeEmSegundos $memFreio.ultimaAcaoEm
    if (-not $horas -or $horas -gt 43200) {
        Anotar "PARAR-TUDO.flag presente: nao vou mexer em nada."
        Avisar "O sistema esta parado de proposito" "Existe o arquivo PARAR-TUDO.flag na pasta do bot. Enquanto ele estiver la, eu nao levanto nada. Apague o arquivo para voltar ao normal." 3
        $memFreio.ultimaAcaoEm = (Get-Date).ToString("o")
        GravarMemoria $memFreio
    }
    exit 0
}

# ---- 0. O vigia do CHAT esta vivo? So avisa: quem religa e a conversa.
#
# Vem antes de tudo porque o resto do script sai cedo quando a escuta esta
# saudavel, e ai esta conferencia nunca rodaria. Protegida por try: um erro aqui
# vai para o log e nao pode impedir o vigia de cuidar do supervisor e da escuta.
try {
    . (Join-Path $PASTA_BOT "vigia-chat.ps1")
    $intencaoChat = LerJson $INTENCAO
    $escutaDesligadaDeProposito =
        $intencaoChat -and
        ($intencaoChat.PSObject.Properties.Name -contains "ligada") -and
        (-not [bool]$intencaoChat.ligada)
    # Escuta desligada de proposito: nao chega mensagem, entao nao ha o que vigiar.
    if (-not $escutaDesligadaDeProposito) {
        ConferirVigiaDoChat (Join-Path $PASTA_TROCA "vigia-chat-estado.json") | Out-Null
    }
} catch {
    Anotar "conferencia do vigia do chat falhou: $($_.Exception.Message)"
}

$memoria = LerMemoria
$hoje = (Get-Date).ToString("yyyy-MM-dd")
if ($memoria.dia -ne $hoje) {
    $memoria.dia = $hoje
    $memoria.acoes = 0
}

$idadeUltimaAcao = IdadeEmSegundos $memoria.ultimaAcaoEm
$emCarencia = ($idadeUltimaAcao -ne $null) -and ($idadeUltimaAcao -lt ($CARENCIA_MIN * 60))

# ---- 1. O supervisor esta de pe e respondendo?

$status = $null
if (ProcessoSupervisorExiste) {
    $status = ChamarSupervisor "status" "GET" 20
}

if (-not $status) {
    if ($emCarencia) {
        Anotar "supervisor sem resposta, mas em carencia ($([int]($idadeUltimaAcao/60))min desde a ultima acao)"
        exit 0
    }

    Anotar "supervisor sem resposta. Subindo."
    $subiu = SubirSupervisor
    $memoria.ultimaAcaoEm = (Get-Date).ToString("o")
    GravarMemoria $memoria

    if (-not $subiu) {
        Avisar "Nao consegui subir o supervisor" "O vigia tentou e falhou. O sistema esta fora do ar: nada e recebido e nada e enviado." 5
        exit 1
    }

    Start-Sleep -Seconds 15

    $status = ChamarSupervisor "status" "GET" 20
    if (-not $status) {
        Avisar "Subi o supervisor, mas ele nao responde" "O processo subiu e a porta nao respondeu. Pode ser o Tailscale que ainda nao levantou. Vou tentar de novo na proxima rodada." 4
        exit 1
    }

    Anotar "supervisor voltou."
    Avisar "Religuei o supervisor" "Ele tinha parado e eu subi de novo. A escuta e conferida em seguida." 3
}

# ---- 2. A escuta deveria estar ligada? Ela esta viva?

$intencao = LerJson $INTENCAO
$deveriaEstarLigada = $true
if ($intencao -and $intencao.PSObject.Properties.Name -contains "ligada") {
    $deveriaEstarLigada = [bool]$intencao.ligada
}

if (-not $deveriaEstarLigada) {
    Anotar "a escuta esta desligada de proposito; nao vou mexer."
    exit 0
}

if ($status.escuta_bloqueada -eq $true) {
    Anotar "escuta bloqueada ($($status.motivo_bloqueio)); religar nao resolve."
    exit 0
}

if ($status.motor -eq "rodando") {
    Anotar "o motor esta rodando; nao mexo na escuta agora."
    exit 0
}

if ($status.estado -eq "iniciando" -or $status.estado -eq "parando") {
    Anotar "escuta em transicao ($($status.estado)); espero a proxima rodada."
    exit 0
}

# A pergunta que importa: viva, e nao "existe um processo".
$batimento = LerJson $BATIMENTO
$idadeBatimento = $null
if ($batimento) { $idadeBatimento = IdadeEmSegundos $batimento.quando }

$escutaViva =
    $status.bot -eq "ligado" -and
    $batimento -and
    $batimento.conexao -ne "encerrado" -and
    $idadeBatimento -ne $null -and
    $idadeBatimento -lt $LIMITE_BATIMENTO_S

if ($escutaViva) { exit 0 }

# Recem-subida ainda nao assinou o primeiro batimento: nao e morte.
if ($status.bot -eq "ligado" -and $status.ha -match '^\d+s$') {
    Anotar "escuta subiu agora ($($status.ha)); dou tempo de assinar o batimento."
    exit 0
}

# Batimento que NUNCA existiu nao prova nada. Foi o que aconteceu na primeira
# execucao desta versao: a escuta rodava a versao anterior, sem batimento, e o
# vigia concluiu "caida" com o supervisor dizendo "ligada" ao lado. Quem manda
# sobre o processo e o supervisor; o batimento so acrescenta quando existe.
if (-not $batimento -and $status.bot -eq "ligado") {
    Anotar "sem batimento, mas o supervisor diz que a escuta esta ligada; nao vou mexer (versao antiga do bot?)."
    exit 0
}

$motivo = if ($status.bot -ne "ligado") {
    "o supervisor diz que a escuta esta desligada"
} elseif (-not $batimento) {
    "nao existe batimento nenhum"
} elseif ($batimento.conexao -eq "encerrado") {
    "o ultimo batimento diz que ela encerrou"
} else {
    "o batimento esta parado ha $idadeBatimento segundos (conexao: $($batimento.conexao))"
}

if ($emCarencia) {
    Anotar "escuta caida ($motivo), mas em carencia ($([int]($idadeUltimaAcao/60))min)"
    exit 0
}

if ($memoria.acoes -ge $TETO_ACOES_DIA) {
    Anotar "escuta caida ($motivo), mas o teto de $TETO_ACOES_DIA acoes no dia foi atingido."
    Avisar "Parei de tentar levantar a escuta hoje" "Ja tentei $($memoria.acoes) vezes hoje e ela nao fica de pe. Motivo agora: $motivo.`n`nNao vou insistir para nao virar carrossel de reinicios. Me chame no chat." 5
    $memoria.ultimaAcaoEm = (Get-Date).ToString("o")
    GravarMemoria $memoria
    exit 1
}

Anotar "escuta caida: $motivo. Ligando."

$memoria.acoes = $memoria.acoes + 1
$memoria.ultimaAcaoEm = (Get-Date).ToString("o")
GravarMemoria $memoria

$r = ChamarSupervisor "ligar" "POST" 90

# O supervisor recusa com 409 quando a escuta JA estava ligada. Nesse caso nao
# houve queda nenhuma: avisar "a escuta voltou" seria mentira, e mentira que
# chega como notificacao no celular dela.
if (-not $r) {
    $depoisConflito = ChamarSupervisor "status" "GET" 20
    if ($depoisConflito -and $depoisConflito.bot -eq "ligado") {
        Anotar "o supervisor recusou ligar porque a escuta ja estava ligada; nao era queda."
        $memoria.acoes = [Math]::Max(0, $memoria.acoes - 1)
        GravarMemoria $memoria
        exit 0
    }
}

Start-Sleep -Seconds 20
$depois = ChamarSupervisor "status" "GET" 20

if ($depois -and $depois.bot -eq "ligado") {
    Anotar "escuta ligada de novo."
    Avisar "A escuta voltou" "Ela estava fora do ar ($motivo) e eu liguei de novo. Tentativa $($memoria.acoes) de $TETO_ACOES_DIA hoje." 3
    exit 0
}

$detalhe = if ($r -and $r.mensagem) { $r.mensagem } else { "sem resposta do supervisor" }
Anotar "nao consegui ligar a escuta: $detalhe"
Avisar "Nao consegui levantar a escuta" "Motivo da queda: $motivo.`nResposta do supervisor: $detalhe`n`nVou tentar de novo na proxima rodada." 4
exit 1
