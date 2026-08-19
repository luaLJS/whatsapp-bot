@echo off
REM Clique duas vezes neste arquivo.
REM
REM Ele existe porque nesta maquina o Windows nao tem a opcao "Executar com o
REM PowerShell" para arquivos .ps1, e a politica de execucao de scripts esta
REM indefinida (na pratica, bloqueada). Um .cmd sempre abre.
REM
REM O que ele faz: pede permissao de administrador e roda o registrar-tarefas.ps1,
REM que faz o sistema do WhatsApp subir sozinho quando o computador liga, mesmo
REM antes de voce fazer login.

title Receitech - instalar tarefas

net session >nul 2>&1
if %errorlevel% neq 0 (
    echo.
    echo Preciso de permissao de administrador.
    echo Vai aparecer uma janela do Windows: clique em SIM.
    echo.
    powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0registrar-tarefas.ps1"

echo.
echo ============================================================
echo  Terminou. Agora REINICIE o computador.
echo ============================================================
echo.
pause
