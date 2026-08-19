# Mostra o log do bot ao vivo.
#
# Reabrimos o arquivo a cada volta em vez de segurar um handle aberto: com o
# handle preso, o tamanho podia vir errado (o Windows nao atualiza os dados
# do arquivo enquanto o bot o mantem aberto) e a janela ficava sem mostrar
# nada. Reabrir sempre da o tamanho real, toda vez.
#
# Arquivo mantido em ASCII puro de proposito: com acentos, o PowerShell 5.1
# le o script na codificacao errada e quebra.

$ErrorActionPreference = "Continue"
$caminho = Join-Path $env:LOCALAPPDATA "ReceitechBot\bot.log"
$utf8 = New-Object System.Text.UTF8Encoding($false)

# O QR code e desenhado com blocos (U+2580..U+259F) e vira lixo na janela.
function EhDesenhoDeQr([string]$linha) {
    foreach ($c in $linha.ToCharArray()) {
        $code = [int][char]$c
        if ($code -ge 0x2580 -and $code -le 0x259F) { return $true }
    }
    return $false
}

function Mostrar([string]$texto) {
    foreach ($linha in ($texto -split "`r?`n")) {
        if ($linha.Trim() -eq "") { continue }
        if (EhDesenhoDeQr $linha) { continue }

        $cor = "Gray"
        if ($linha -match "Mensagem enviada com sucesso|Resposta automatica enviada") { $cor = "Green" }
        elseif ($linha -match "\[parada\]") { $cor = "Yellow" }
        elseif ($linha -match "Erro|falhou|FALHOU|invalido") { $cor = "Red" }
        elseif ($linha -match "Enviando mensagem|Enviando resposta") { $cor = "Cyan" }
        elseif ($linha -match "\[troca\]|\[aviso\]|\[estado\]") { $cor = "DarkCyan" }

        Write-Host ("{0}  {1}" -f (Get-Date -Format "HH:mm:ss"), $linha) -ForegroundColor $cor
    }
}

# Le do byte $offset ate o fim. Devolve o novo offset.
function LerNovidades([long]$offset) {
    if (-not (Test-Path $caminho)) { return $offset }

    try {
        $fs = [System.IO.File]::Open(
            $caminho,
            [System.IO.FileMode]::Open,
            [System.IO.FileAccess]::Read,
            [System.IO.FileShare]::ReadWrite
        )
    } catch {
        return $offset
    }

    try {
        $tamanho = $fs.Length

        # Log recomecado (o bot foi reiniciado e o arquivo encolheu).
        if ($tamanho -lt $offset) {
            Write-Host ""
            Write-Host "  --- o log recomecou (bot reiniciado) ---" -ForegroundColor DarkGray
            Write-Host ""
            $offset = 0
        }

        if ($tamanho -gt $offset) {
            $fs.Seek($offset, [System.IO.SeekOrigin]::Begin) | Out-Null
            $quantos = [int]($tamanho - $offset)
            $buffer = New-Object byte[] $quantos
            $lidos = $fs.Read($buffer, 0, $quantos)

            if ($lidos -gt 0) {
                Mostrar $utf8.GetString($buffer, 0, $lidos)
                $offset = $offset + $lidos
            }
        }
    } finally {
        $fs.Close()
    }

    return $offset
}

# Comeca mostrando so as ultimas linhas do que ja existe. Despejar o log
# inteiro fazia tudo rolar rapido demais e parecia que nada aparecia.
$offset = 0
$ULTIMAS_LINHAS = 25

if (Test-Path $caminho) {
    try {
        $fs = [System.IO.File]::Open($caminho, 'Open', 'Read', 'ReadWrite')
        $tamanho = $fs.Length
        $offset = $tamanho

        $inicio = [Math]::Max(0, $tamanho - 32768)
        $fs.Seek($inicio, [System.IO.SeekOrigin]::Begin) | Out-Null
        $quantos = [int]($tamanho - $inicio)

        $texto = ""
        if ($quantos -gt 0) {
            $buffer = New-Object byte[] $quantos
            $lidos = $fs.Read($buffer, 0, $quantos)
            if ($lidos -gt 0) { $texto = $utf8.GetString($buffer, 0, $lidos) }
        }
        $fs.Close()

        Write-Host "  ---------- ULTIMAS LINHAS ANTES DE AGORA ----------" -ForegroundColor DarkYellow
        Write-Host ""

        $linhas = @()
        foreach ($l in ($texto -split "`r?`n")) {
            if ($l.Trim() -eq "") { continue }
            if (EhDesenhoDeQr $l) { continue }
            $linhas += $l
        }

        if ($linhas.Count -eq 0) {
            Write-Host "  (o bot ainda nao escreveu nada)" -ForegroundColor DarkGray
        } else {
            $mostrar = $linhas | Select-Object -Last $ULTIMAS_LINHAS
            foreach ($l in $mostrar) { Mostrar $l }
        }
    } catch {
        Write-Host "  (nao consegui abrir o log: $_)" -ForegroundColor Red
    }
} else {
    Write-Host "  (o log ainda nao existe - o bot nunca foi ligado)" -ForegroundColor DarkGray
}

Write-Host ""
Write-Host "  ---------- DAQUI PARA BAIXO E AO VIVO ----------" -ForegroundColor DarkYellow
Write-Host "  (feche a janela quando quiser; isso nao desliga o bot)" -ForegroundColor DarkGray
Write-Host ""

# Nas pausas entre mensagens o bot fica ate 1min15s calado (e ate 8min nas
# pausas longas). Sem sinal de vida, a janela parece travada.
$ultimaNovidade = Get-Date
$ultimoAviso = Get-Date

while ($true) {
    $novo = LerNovidades $offset

    if ($novo -ne $offset) {
        $offset = $novo
        $ultimaNovidade = Get-Date
        $ultimoAviso = Get-Date
    } else {
        $paradoHa = ((Get-Date) - $ultimaNovidade).TotalSeconds
        $desdeAviso = ((Get-Date) - $ultimoAviso).TotalSeconds

        if ($paradoHa -ge 30 -and $desdeAviso -ge 30) {
            Write-Host (
                "{0}  (bot em pausa - sem novidade ha {1}s)" -f `
                    (Get-Date -Format "HH:mm:ss"), [int]$paradoHa
            ) -ForegroundColor DarkGray
            $ultimoAviso = Get-Date
        }
    }

    Start-Sleep -Milliseconds 700
}
