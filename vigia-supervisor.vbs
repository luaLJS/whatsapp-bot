' Roda o vigia-supervisor.ps1 sem abrir janela preta na tela.
'
' Existe so por causa disso: a tarefa roda de 10 em 10 minutos, 144 vezes por
' dia, e um piscar de janela a cada vez seria insuportavel. Mesmo motivo do
' iniciar-supervisor.vbs.
'
' Caminho completo do powershell de proposito: pela tarefa agendada o PATH
' pode nao ter o que se espera, e um nome solto falharia calado.
Option Explicit

Dim shell, fso, pasta, ps, aspas, comando

Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

aspas = Chr(34)
pasta = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = pasta

ps = "C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"
If Not fso.FileExists(ps) Then ps = "powershell.exe"

comando = aspas & ps & aspas & _
          " -NonInteractive -NoProfile -ExecutionPolicy Bypass -File " & _
          aspas & pasta & "\vigia-supervisor.ps1" & aspas

' 0 = janela escondida. False = nao espera terminar.
shell.Run comando, 0, False
