# Vigia do supervisor.
#
# Por que existe: o atalho da pasta Inicializar sobe o supervisor UMA vez, no
# login. Se o processo morrer no meio do dia, nada o levanta. Em 10/08/2026 ele
# foi encerrado depois das 15h e ficou 18 horas fora do ar com o PC ligado o
# tempo todo: nenhuma mensagem saiu e nenhuma foi recebida nesse periodo.
#
# Roda de 10 em 10 minutos pelo Agendador de Tarefas do Windows. Quando esta
# tudo certo ele nao faz nada e nao escreve nada: silencio e o normal.

$ErrorActionPreference = "Stop"

$PASTA_BOT = "C:\Users\ljsen\DEV RECEITECH\whatsapp-bot"
$PASTA_DW = "C:\Users\ljsen\DEV RECEITECH\dw-receitech"
$VBS = Join-Path $PASTA_BOT "iniciar-supervisor.vbs"
$LOG = Join-Path $env:LOCALAPPDATA "ReceitechBot\vigia-supervisor.log"
$NODE = "C:\Program Files\nodejs\node.exe"

function Anotar($texto) {
    try {
        $pasta = Split-Path -Parent $LOG
        if (-not (Test-Path $pasta)) { New-Item -ItemType Directory -Force $pasta | Out-Null }
        Add-Content -Path $LOG -Value "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $texto" -Encoding utf8
    } catch {}
}

# Aviso no celular pelo mesmo ntfy que o bot ja usa. So dispara quando o vigia
# precisou agir, entao nao vira barulho.
function Avisar($titulo, $texto, $prioridade) {
    try {
        $env_txt = Get-Content (Join-Path $PASTA_BOT ".env") -Raw -ErrorAction Stop
        $topico = [regex]::Match($env_txt, '(?m)^NTFY_TOPIC=(.*)$').Groups[1].Value.Trim()
        $servidor = [regex]::Match($env_txt, '(?m)^NTFY_SERVER=(.*)$').Groups[1].Value.Trim()
        if (-not $topico) { return }
        if (-not $servidor) { $servidor = "https://ntfy.sh" }

        $corpo = @{ topic = $topico; title = $titulo; message = $texto; priority = $prioridade } | ConvertTo-Json -Compress
        Invoke-RestMethod -Method Post -Uri "$servidor/" -Body $corpo -ContentType "application/json" -TimeoutSec 15 | Out-Null
    } catch {
        Anotar "aviso no celular falhou: $($_.Exception.Message)"
    }
}

function SupervisorVivo {
    # Filtro pelo caminho completo de proposito: so "supervisor.js" poderia
    # casar com outra coisa no futuro.
    $p = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
         Where-Object { $_.CommandLine -like "*whatsapp-bot\supervisor.js*" }
    return [bool]$p
}

# ---------------------------------------------------------------- checagem

if (SupervisorVivo) { exit 0 }

Anotar "supervisor NAO esta rodando. Subindo pelo iniciar-supervisor.vbs."

try {
    & "C:\Windows\System32\wscript.exe" $VBS
} catch {
    Anotar "falha ao chamar o vbs: $($_.Exception.Message)"
    Avisar "Supervisor caiu e nao subiu" "O vigia tentou religar e falhou: $($_.Exception.Message)" 5
    exit 1
}

Start-Sleep -Seconds 12

if (-not (SupervisorVivo)) {
    Anotar "FALHOU: o supervisor nao subiu."
    Avisar "Supervisor caiu e nao subiu" "O vigia tentou religar de 10 em 10 minutos e nao conseguiu. O bot esta fora do ar." 5
    exit 1
}

Anotar "supervisor voltou."

# O bot nao sobe junto quando a marca da ligada automatica ja foi gravada hoje,
# e no meio do dia ela quase sempre ja foi. Como o supervisor morto significa
# queda, e nao desligamento proposital dela (desligar pelo iPhone mantem o
# supervisor vivo), o certo aqui e devolver o bot ao ar.
$statusTexto = ""
try {
    Push-Location $PASTA_DW
    $statusTexto = & $NODE "tools/sup.js" "status" 2>&1 | Out-String
    if ($statusTexto -notmatch '"bot":\s*"ligado"') {
        Anotar "bot estava desligado; ligando."
        & $NODE "tools/sup.js" "ligar" 2>&1 | Out-String | Out-Null
        Start-Sleep -Seconds 5
        $statusTexto = & $NODE "tools/sup.js" "status" 2>&1 | Out-String
    }
    Pop-Location
} catch {
    try { Pop-Location } catch {}
    Anotar "erro ao conferir/ligar o bot: $($_.Exception.Message)"
}

if ($statusTexto -match '"bot":\s*"ligado"') {
    Anotar "bot ligado. Tudo normalizado."
    Avisar "Supervisor caiu e eu religuei" "O supervisor tinha parado. O vigia subiu ele e o bot voltou a ligado." 3
} else {
    Anotar "supervisor de pe, mas o bot NAO subiu."
    Avisar "Supervisor voltou, bot nao" "Religuei o supervisor, mas o bot continua desligado. Precisa de olhada." 5
}

exit 0
