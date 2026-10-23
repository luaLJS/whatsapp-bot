# Confere se o vigia do CHAT esta vivo. Carregado pelo vigia-supervisor.ps1.
#
# Por que existe: o vigia do chat (tools/vigia-pendencias.js) vive dentro de uma
# conversa do Claude, que o religa a cada 30 minutos. Se a conversa para, ele
# morre calado, e o silencio dele e igual ao silencio de "nao chegou mensagem".
# Ficou morto de 13/10 a 23/10/2026 sem ninguem saber; a Luana descobriu por
# acaso. Este arquivo nao religa nada (quem religa e a conversa): ele so garante
# que ela fique sabendo pelo celular.
#
# Vivo = existe um processo do vigia com MENOS de 35 minutos. A ferramenta que o
# segura encerra o processo aos 30 minutos, entao um processo mais velho que
# isso e orfao: a conversa morreu de repente e ele ficou falando para uma
# parede (achamos um de 28 horas em 18/09). Orfao conta como morto.
#
# Entre expirar e ser religado ha uma brecha normal de segundos a minutos. Por
# isso so avisa depois de 10 minutos seguidos sem vigia vivo.

$VIGIA_CHAT_IDADE_MAX_MIN = 35
$VIGIA_CHAT_CARENCIA_MIN = 10
# Lembrete enquanto continuar morto. So de dia: o primeiro aviso sai a qualquer
# hora, os lembretes nao acordam ninguem.
$VIGIA_CHAT_LEMBRETE_H = 3
$VIGIA_CHAT_LEMBRETE_DAS = 8
$VIGIA_CHAT_LEMBRETE_ATE = 22

function ProcessosDoVigiaDoChat {
    $lista = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
             Where-Object { $_.CommandLine -like "*vigia-pendencias.js*" }
    return @($lista | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; criadoEm = $_.CreationDate } })
}

# $buscarProcessos e $agora existem para o teste simular os casos sem depender
# de processo de verdade. Em uso normal ficam no padrao.
function ConferirVigiaDoChat($arquivoEstado, [scriptblock]$buscarProcessos = $null, $agora = $null) {
    if (-not $agora) { $agora = Get-Date }
    if (-not $buscarProcessos) { $buscarProcessos = { ProcessosDoVigiaDoChat } }

    $estado = $null
    try {
        if (Test-Path $arquivoEstado) {
            $estado = Get-Content $arquivoEstado -Raw -ErrorAction Stop | ConvertFrom-Json
        }
    } catch {
        $estado = $null
    }

    $processos = @(& $buscarProcessos)
    $vivos = @($processos | Where-Object { ($agora - $_.criadoEm).TotalMinutes -lt $VIGIA_CHAT_IDADE_MAX_MIN })
    $orfaos = @($processos | Where-Object { ($agora - $_.criadoEm).TotalMinutes -ge $VIGIA_CHAT_IDADE_MAX_MIN })

    if ($vivos.Count -gt 0) {
        if ($estado -and $estado.avisadoEm) {
            Anotar "vigia do chat voltou (pid $($vivos[0].pid))."
            Avisar "O vigia do chat voltou" "Ele esta rodando de novo. O que chegou enquanto ele estava parado aparece no chat como CHEGOU ENQUANTO EU NAO OLHAVA." 2
        }
        if ($estado) { Remove-Item $arquivoEstado -ErrorAction SilentlyContinue }
        return "vivo"
    }

    $sumiuEm = if ($estado -and $estado.sumiuEm) { [datetime]$estado.sumiuEm } else { $agora }
    $avisadoEm = if ($estado -and $estado.avisadoEm) { [datetime]$estado.avisadoEm } else { $null }
    $minutosSumido = ($agora - $sumiuEm).TotalMinutes

    $resultado = "sumido"
    if ($minutosSumido -ge $VIGIA_CHAT_CARENCIA_MIN) {
        $detalhe = if ($orfaos.Count -gt 0) {
            "Achei um vigia orfao (pid $($orfaos[0].pid)), de pe sem conversa nenhuma ouvindo."
        } else {
            "Nao ha nenhum vigia rodando."
        }
        $desde = $sumiuEm.ToString("dd/MM 'as' HH:mm")

        if (-not $avisadoEm) {
            Anotar "vigia do chat parado desde $desde. $detalhe Avisando."
            Avisar "O vigia do chat parou" "Desde $desde ninguem esta acompanhando as mensagens no chat. $detalhe`n`nNada se perde: o bot continua gravando tudo. Abra a conversa do bot e peca para religar o vigia." 4
            $avisadoEm = $agora
            $resultado = "avisou"
        } elseif (($agora - $avisadoEm).TotalHours -ge $VIGIA_CHAT_LEMBRETE_H -and
                  $agora.Hour -ge $VIGIA_CHAT_LEMBRETE_DAS -and $agora.Hour -lt $VIGIA_CHAT_LEMBRETE_ATE) {
            Anotar "vigia do chat continua parado desde $desde. Lembrando."
            Avisar "O vigia do chat continua parado" "Parado desde $desde. $detalhe Abra a conversa do bot e peca para religar o vigia." 3
            $avisadoEm = $agora
            $resultado = "lembrou"
        }
    }

    try {
        @{ sumiuEm = $sumiuEm.ToString("o"); avisadoEm = if ($avisadoEm) { $avisadoEm.ToString("o") } else { $null } } |
            ConvertTo-Json -Compress | Set-Content -Path $arquivoEstado -Encoding utf8
    } catch {
        Anotar "nao consegui gravar o estado do vigia do chat: $($_.Exception.Message)"
    }

    return $resultado
}
