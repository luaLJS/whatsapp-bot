// Mostra o log do bot ao vivo.
//
// Feito em Node (e nao em PowerShell) de proposito: o PowerShell 5.1 tem
// armadilhas de codificacao e de console que faziam a janela mostrar o log
// como vazio em algumas situacoes.
//
// Reabrimos o arquivo a cada leitura em vez de segurar um handle: com o bot
// escrevendo, o tamanho vindo de um handle antigo podia ficar defasado.

const fs = require("fs");
const path = require("path");

const LOG =
  process.env.BOT_LOG_FILE ||
  path.join(process.env.LOCALAPPDATA || ".", "ReceitechBot", "bot.log");

const ULTIMAS_LINHAS = 30;
const INTERVALO_MS = 700;
const AVISO_SILENCIO_S = 30;

const cores = {
  cinza: "\x1b[90m",
  verde: "\x1b[32m",
  amarelo: "\x1b[33m",
  vermelho: "\x1b[31m",
  ciano: "\x1b[36m",
  normal: "\x1b[37m",
  reset: "\x1b[0m",
};

// O QR e desenhado com blocos (U+2580..U+259F) e vira lixo na janela.
function ehDesenhoDeQr(linha) {
  for (const ch of linha) {
    const c = ch.codePointAt(0);
    if (c >= 0x2580 && c <= 0x259f) return true;
  }
  return false;
}

function corDaLinha(l) {
  if (/Mensagem enviada com sucesso|Resposta automatica enviada|enviada$/i.test(l))
    return cores.verde;
  if (/\[parada\]/.test(l)) return cores.amarelo;
  if (/Erro|falhou|FALHOU|invalido|Connection Closed/i.test(l)) return cores.vermelho;
  if (/Enviando mensagem|Enviando resposta|Preparando envio/i.test(l)) return cores.ciano;
  if (/\[troca\]|\[aviso\]|\[estado\]|\[reconcile\]/.test(l)) return cores.cinza;
  return cores.normal;
}

function hora() {
  return new Date().toLocaleTimeString("pt-BR", { hour12: false });
}

function imprimir(texto) {
  for (const linha of texto.split(/\r?\n/)) {
    if (!linha.trim()) continue;
    if (ehDesenhoDeQr(linha)) continue;
    process.stdout.write(
      `${cores.cinza}${hora()}${cores.reset}  ${corDaLinha(linha)}${linha}${cores.reset}\n`,
    );
  }
}

// Duas formas de obter o log, nesta ordem:
//
// 1. Pelo supervisor (HTTP). E o caminho preferido porque o supervisor roda
//    o tempo todo e consegue ler o arquivo mesmo com o bot escrevendo.
// 2. Direto do arquivo, como reserva.
//
// Ler direto se mostrou pouco confiavel em algumas sessoes do Windows: o
// sistema devolvia tamanho zero mesmo com o arquivo cheio.
function carregarEnv() {
  const env = {};
  try {
    const texto = fs.readFileSync(path.join(__dirname, ".env"), "utf8");
    for (const linha of texto.split(/\r?\n/)) {
      const m = linha.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/i);
      if (m) env[m[1]] = m[2];
    }
  } catch {}
  return env;
}

const env = carregarEnv();
const SUP_URL = `http://${env.SUPERVISOR_BIND || "127.0.0.1"}:${env.SUPERVISOR_PORT || 8790}`;
const SUP_TOKEN = env.SUPERVISOR_TOKEN || "";

async function lerPeloSupervisor() {
  if (!SUP_TOKEN) return null;

  try {
    const controlador = new AbortController();
    const timeout = setTimeout(() => controlador.abort(), 5000);

    const resp = await fetch(`${SUP_URL}/log?linhas=200`, {
      headers: { "X-Token": SUP_TOKEN },
      signal: controlador.signal,
    });

    clearTimeout(timeout);
    if (!resp.ok) return null;

    const dados = await resp.json();
    return typeof dados.log === "string" ? dados.log : null;
  } catch {
    return null;
  }
}

function lerDoArquivo() {
  try {
    const b = fs.readFileSync(LOG);
    return b.length ? b.toString("utf8") : null;
  } catch {
    return null;
  }
}

async function lerLog() {
  const viaSupervisor = await lerPeloSupervisor();
  if (viaSupervisor && viaSupervisor.trim()) {
    return { texto: viaSupervisor, origem: "supervisor" };
  }

  const viaArquivo = lerDoArquivo();
  if (viaArquivo && viaArquivo.trim()) {
    return { texto: viaArquivo, origem: "arquivo" };
  }

  return { texto: "", origem: "nenhuma" };
}

// Deixa um registro do que esta execucao encontrou. Serve para diagnosticar
// quando a janela nao mostra o que deveria: assim da para ver depois se ela
// chegou a rodar e o que enxergou.
function anotarDiagnostico(texto) {
  try {
    fs.appendFileSync(
      path.join(path.dirname(LOG), "ver-bot-diagnostico.txt"),
      `[${new Date().toISOString()}] ${texto}\n`,
      "utf8",
    );
  } catch {}
}

// Guarda as linhas ja mostradas para nao repetir. Trabalhamos por linha (e
// nao por posicao em bytes) porque o supervisor entrega o log ja em linhas.
const jaMostradas = new Set();
let ultimaNovidade = Date.now();
let ultimoAviso = Date.now();
let primeiraVez = true;

function chaveDaLinha(linha, indice) {
  return `${indice}|${linha}`;
}

async function atualizar() {
  const { texto, origem } = await lerLog();

  const linhas = texto
    .split(/\r?\n/)
    .filter((l) => l.trim() && !ehDesenhoDeQr(l));

  if (primeiraVez) {
    primeiraVez = false;

    anotarDiagnostico(
      `abriu | origem=${origem} | ${texto.length} caracteres | ${linhas.length} linhas | node=${process.version}`,
    );

    console.log(`${cores.cinza}  origem: ${origem}${cores.reset}`);
    console.log(`${cores.cinza}  ${linhas.length} linhas encontradas${cores.reset}`);
    console.log("");
    console.log(`${cores.amarelo}  ---------- ULTIMAS LINHAS ANTES DE AGORA ----------${cores.reset}`);
    console.log("");

    if (!linhas.length) {
      console.log(
        `${cores.amarelo}  Nao consegui ler o log por nenhum caminho.${cores.reset}`,
      );
      console.log(
        `${cores.cinza}  (o supervisor esta ligado? o bot ja foi iniciado alguma vez?)${cores.reset}`,
      );
    } else {
      const recentes = linhas.slice(-ULTIMAS_LINHAS);
      imprimir(recentes.join("\n"));
    }

    // Marca tudo que ja existe como visto.
    linhas.forEach((l, i) => jaMostradas.add(chaveDaLinha(l, i)));

    console.log("");
    console.log(`${cores.amarelo}  ---------- DAQUI PARA BAIXO E AO VIVO ----------${cores.reset}`);
    console.log(`${cores.cinza}  (feche a janela quando quiser; isso nao desliga o bot)${cores.reset}`);
    console.log("");
    return;
  }

  const novas = [];
  linhas.forEach((l, i) => {
    const chave = chaveDaLinha(l, i);
    if (!jaMostradas.has(chave)) {
      jaMostradas.add(chave);
      novas.push(l);
    }
  });

  if (novas.length) {
    imprimir(novas.join("\n"));
    ultimaNovidade = Date.now();
    ultimoAviso = Date.now();
    return;
  }

  // Nas pausas entre mensagens o bot fica calado por minutos. Sem sinal de
  // vida, a janela parece travada.
  const paradoS = Math.round((Date.now() - ultimaNovidade) / 1000);
  const desdeAvisoS = (Date.now() - ultimoAviso) / 1000;

  if (paradoS >= AVISO_SILENCIO_S && desdeAvisoS >= AVISO_SILENCIO_S) {
    console.log(
      `${cores.cinza}${hora()}  (bot em pausa - sem novidade ha ${paradoS}s)${cores.reset}`,
    );
    ultimoAviso = Date.now();
  }
}

atualizar();
setInterval(atualizar, 2000);
