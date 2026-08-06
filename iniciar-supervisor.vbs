' Sobe o supervisor sem abrir janela preta na tela.
' O supervisor fica pronto para receber os comandos do iPhone (ligar,
' desligar, status) e rodar o motor nos horarios. Se o horario de ligar o bot
' ja tiver passado hoje e ele ainda nao tiver subido, o supervisor liga o bot
' na propria subida: e isso que cobre o PC que passou a noite dormindo.
'
' Caminho completo do node de proposito: pela tarefa agendada o PATH nao tem
' o node, e um "node" solto falharia calado.
Option Explicit

Dim shell, fso, pasta, node, logDir, logFile, aspas, comando

Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

aspas = Chr(34)
pasta = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = pasta

node = "C:\Program Files\nodejs\node.exe"
If Not fso.FileExists(node) Then node = "node"

logDir = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\ReceitechBot"
If Not fso.FolderExists(logDir) Then fso.CreateFolder(logDir)
' Arquivo separado de proposito: o supervisor.log agora e escrito pelo proprio
' supervisor. Aqui guardamos so o ERRO (stderr): porta ocupada, erro de
' sintaxe, stack trace. E justamente o que aparece quando ele nem chega a
' iniciar, e por isso nao caberia no log que ele mesmo escreve.
logFile = logDir & "\supervisor-saida.log"

comando = "cmd /c " & aspas & aspas & node & aspas & " " & _
          aspas & pasta & "\supervisor.js" & aspas & " > NUL 2>> " & _
          aspas & logFile & aspas & aspas

shell.Run comando, 0, False
