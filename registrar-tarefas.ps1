# RODE ESTE ARQUIVO UMA VEZ, COMO ADMINISTRADOR.
#
# Clique com o botao direito e escolha "Executar com o PowerShell". Se pedir
# permissao de administrador, aceite. Ele NAO pede a sua senha do Windows em
# nenhum momento.
#
# O que ele faz, e por que:
#
#  1. Registra duas tarefas para rodarem ESTANDO VOCE CONECTADA OU NAO. Hoje
#     todos os gatilhos exigem voce logada, e foi por isso que no dia 14/08 o
#     sistema ficou fora do ar das 10:41 as 16:08: a maquina foi desligada e,
#     quando voltou, nada subiu ate voce fazer login.
#
#  2. Desativa o atalho da pasta Inicializar. Ele sobe um supervisor a cada
#     login, e com a tarefa nova cuidando disso, dois supervisores brigariam
#     pela mesma porta e pela mesma sessao do WhatsApp. O atalho e guardado,
#     nao apagado: da para voltar atras.
#
# Depois de rodar, REINICIE o computador. O reinicio e o que troca o dono do
# supervisor, e serve de teste.

$ErrorActionPreference = "Stop"

$PASTA_BOT = "C:\Users\ljsen\DEV RECEITECH\whatsapp-bot"
$CONTA = "$env:COMPUTERNAME\$env:USERNAME"

function EhAdministrador {
    $identidade = [Security.Principal.WindowsIdentity]::GetCurrent()
    $papel = New-Object Security.Principal.WindowsPrincipal($identidade)
    return $papel.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# Pausa que funciona nos dois modos. O menu "Executar com o PowerShell" do
# Windows roda em modo nao interativo, e la o Read-Host lanca erro e a janela
# fecha na hora - foi o que aconteceu na primeira tentativa.
function Pausar($mensagem) {
    Write-Host ""
    try {
        Read-Host $mensagem | Out-Null
    } catch {
        Write-Host "$mensagem (fechando em 30 segundos)"
        Start-Sleep -Seconds 30
    }
}

# O menu "Executar com o PowerShell" NAO pede permissao de administrador. Em vez
# de mandar ela procurar outro caminho, o script se relanca pedindo a permissao:
# do lado dela, aparece a janela azul do Windows e basta clicar em Sim.
if (-not (EhAdministrador)) {
    Write-Host "Preciso de permissao de administrador. Vou pedir agora..." -ForegroundColor Yellow
    Write-Host "(uma janela do Windows vai aparecer; clique em Sim)"

    try {
        Start-Process powershell.exe -Verb RunAs -ArgumentList @(
            "-NoProfile",
            "-ExecutionPolicy", "Bypass",
            "-File", "`"$PSCommandPath`""
        )
    } catch {
        Write-Host ""
        Write-Host "Voce recusou a permissao ou ela nao foi concedida." -ForegroundColor Red
        Write-Host "Sem administrador nao da para registrar as tarefas."
        Pausar "Pressione Enter para fechar"
    }

    exit 0
}

# Devolve $true se registrou. NAO lanca: uma tarefa que falha nao pode impedir
# a outra de ser registrada nem abortar o resto do script.
function Registrar($nome, $arquivoXml) {
    $caminho = Join-Path $PASTA_BOT $arquivoXml

    if (-not (Test-Path $caminho)) {
        Write-Host "nao achei o arquivo $caminho" -ForegroundColor Red
        return $false
    }

    # O prologo do XML NAO pode declarar codificacao. O Get-Content entrega o
    # texto ja convertido para o formato interno do PowerShell, e o Windows
    # recusa com "nao e possivel alternar codificacao" se o cabecalho disser
    # UTF-8. Foi o erro da primeira tentativa, em 17/08/2026.
    $xml = Get-Content -Raw -Path $caminho
    $xml = $xml -replace '<\?xml[^>]*\?>', '<?xml version="1.0"?>'

    $tinhaAntes = $null
    try {
        $tinhaAntes = Get-ScheduledTask -TaskName $nome -ErrorAction Stop
    } catch {}

    if ($tinhaAntes) {
        try {
            Unregister-ScheduledTask -TaskName $nome -Confirm:$false -ErrorAction Stop
            Write-Host "  (tarefa anterior removida)"
        } catch {
            Write-Host "  nao consegui remover a anterior: $($_.Exception.Message)" -ForegroundColor Yellow
        }
    }

    try {
        Register-ScheduledTask -TaskName $nome -Xml $xml -Force | Out-Null
        Write-Host "tarefa registrada: $nome" -ForegroundColor Green
        return $true
    } catch {
        Write-Host "  primeira tentativa falhou: $($_.Exception.Message)" -ForegroundColor Yellow
    }

    try {
        Write-Host "  (tentando de novo informando a conta $CONTA)"
        Register-ScheduledTask -TaskName $nome -Xml $xml -User $CONTA -Force | Out-Null
        Write-Host "tarefa registrada: $nome" -ForegroundColor Green
        return $true
    } catch {
        Write-Host "NAO consegui registrar $nome" -ForegroundColor Red
        Write-Host "  motivo: $($_.Exception.Message)" -ForegroundColor Red

        if ($tinhaAntes) {
            Write-Host "  a tarefa anterior foi removida; me chame no chat para eu devolver." -ForegroundColor Red
        }
        return $false
    }
}

Write-Host ""
$okSupervisor = Registrar "Receitech - supervisor" "tarefa-supervisor.xml"
$okVigia = Registrar "Receitech - vigia do supervisor" "tarefa-vigia.xml"

if (-not $okSupervisor) {
    Write-Host ""
    Write-Host "A tarefa do supervisor NAO foi registrada." -ForegroundColor Red
    Write-Host "Vou deixar o atalho da pasta Inicializar no lugar, senao o sistema"
    Write-Host "deixaria de subir quando voce entra no Windows."
    Pausar "Pressione Enter para fechar"
    exit 1
}

$atalho = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Startup\Receitech Supervisor.lnk"
if (Test-Path $atalho) {
    $guardado = Join-Path $env:LOCALAPPDATA "ReceitechBot\Receitech Supervisor.lnk.desativado"
    Move-Item $atalho $guardado -Force
    Write-Host "atalho da pasta Inicializar desativado" -ForegroundColor Green
    Write-Host "  (guardado em $guardado, da para voltar atras)"
}

Write-Host ""
Write-Host "CONFERINDO. A linha 'Modo de Logon' NAO pode dizer 'Interativo apenas':" -ForegroundColor Cyan
schtasks /query /tn "Receitech - supervisor" /fo LIST /v | Select-String "Modo de Logon", "Status"
schtasks /query /tn "Receitech - vigia do supervisor" /fo LIST /v | Select-String "Modo de Logon", "Status"

Write-Host ""
Write-Host "PRONTO. Agora reinicie o computador." -ForegroundColor Green
Write-Host ""
Write-Host "Depois do reinicio, o teste: NAO faca login. Pelo celular, veja se o"
Write-Host "sistema responde. Se responder antes de voce digitar a senha, funcionou."
Write-Host ""
Write-Host "Obs.: a suspensao automatica NAO foi mexida. Medimos em 17/08 que a sua"
Write-Host "maquina nao esta ficando suspensa (as entradas em espera duram segundos)."
Write-Host "Se um dia isso mudar, o comando para desligar na tomada e:"
Write-Host "  powercfg /change standby-timeout-ac 0"
Write-Host ""
Pausar "Pressione Enter para fechar"
