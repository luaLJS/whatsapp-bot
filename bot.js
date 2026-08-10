const contadorSessao = {};

// Telefones que ja receberam mensagem nesta subida do bot. Existe porque a
// mesma pessoa pode ter mais de um cadastro com o mesmo numero: as travas por
// user_id nao pegam esse caso, e ela receberia a mensagem duas vezes.
const telefonesAtendidosNaSessao = new Set();

const CADENCE_CONFIG = {
  // Janela de envio de campanhas: 10h as 19h (envia de 10:00 ate 18:59).
  // Definida em 03/08/2026 - antes era ate 22h, tarde demais para o
  // publico. Respostas a quem pediu opt-out sao a unica excecao: essas
  // saem na hora, em qualquer horario.
  sendingWindow: {
    startHour: 10,
    endHour: 19,
  },
  normalDelaySeconds: {
    minRange: [43, 57],
    modeRange: [58, 70],
    maxRange: [70, 95],
  },
  jitterPercentRange: [0.2, 0.4],
  longPauseAfterMessagesRange: [7, 11],
  longPauseSecondsRange: [180, 480],
  hourlyLimitMessagesRange: [17, 25],
  hourlyCooldownSecondsRange: [180, 600],
  errorBackoffSecondsRange: [300, 1200],
  typing: {
    charsPerSecondRange: [7, 15],
    beforeTypingSecondsRange: [0.4, 2.5],
    afterTypingSecondsRange: [0.2, 1.2],
    minTypingSecondsRange: [1.5, 3],
    maxTypingSecondsRange: [10, 22],
    jitterPercentRange: [0.15, 0.35],
  },
};

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomFloat(min, max) {
  return Math.random() * (max - min) + min;
}

function randomInt(min, max) {
  return Math.floor(randomFloat(min, max + 1));
}

function randomTriangular(min, max, mode) {
  const u = Math.random();
  const c = (mode - min) / (max - min);

  if (u < c) {
    return min + Math.sqrt(u * (max - min) * (mode - min));
  }

  return max - Math.sqrt((1 - u) * (max - min) * (max - mode));
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function applyJitter(value, minPercent, maxPercent) {
  const percent = randomFloat(minPercent, maxPercent);
  const direction = Math.random() < 0.5 ? -1 : 1;
  return value * (1 + direction * percent);
}

function secondsToMs(seconds) {
  return Math.round(seconds * 1000);
}

function formatDuration(ms) {
  const totalSeconds = Math.ceil(ms / 1000);

  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }

  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds ? `${minutes}min ${seconds}s` : `${minutes}min`;
}

function primeirasFrases(texto, quantidade = 4) {
  const textoNormalizado = String(texto || "").replace(/\s+/g, " ").trim();

  if (!textoNormalizado) {
    return "";
  }

  const frases = textoNormalizado.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [
    textoNormalizado,
  ];

  return frases.slice(0, quantidade).join(" ").trim();
}

function media(min, max) {
  return (min + max) / 2;
}

function sortearRange([min, max], decimals = 0) {
  const value = decimals > 0 ? randomFloat(min, max) : randomInt(min, max);
  return Number(value.toFixed(decimals));
}

function criarPerfilCadenciaSessao() {
  const normalMin = sortearRange(CADENCE_CONFIG.normalDelaySeconds.minRange);
  let normalMode = sortearRange(CADENCE_CONFIG.normalDelaySeconds.modeRange);
  let normalMax = sortearRange(CADENCE_CONFIG.normalDelaySeconds.maxRange);

  normalMode = Math.max(normalMode, normalMin + 1);
  normalMax = Math.max(normalMax, normalMode + 1);

  const typingMin = sortearRange(CADENCE_CONFIG.typing.minTypingSecondsRange, 1);
  let typingMax = sortearRange(CADENCE_CONFIG.typing.maxTypingSecondsRange, 1);
  typingMax = Math.max(typingMax, typingMin + 1);

  return {
    normalDelaySeconds: {
      min: normalMin,
      mode: normalMode,
      max: normalMax,
    },
    jitterPercent: sortearRange(CADENCE_CONFIG.jitterPercentRange, 2),
    longPauseAfterMessages: sortearRange(
      CADENCE_CONFIG.longPauseAfterMessagesRange,
    ),
    hourlyLimitMessages: sortearRange(
      CADENCE_CONFIG.hourlyLimitMessagesRange,
    ),
    typing: {
      charsPerSecond: sortearRange(
        CADENCE_CONFIG.typing.charsPerSecondRange,
        1,
      ),
      beforeTypingSeconds: CADENCE_CONFIG.typing.beforeTypingSecondsRange,
      afterTypingSeconds: CADENCE_CONFIG.typing.afterTypingSecondsRange,
      minTypingSeconds: typingMin,
      maxTypingSeconds: typingMax,
      jitterPercent: sortearRange(CADENCE_CONFIG.typing.jitterPercentRange, 2),
    },
  };
}

function descreverPerfilCadencia(perfil) {
  return [
    `delay triangular ${perfil.normalDelaySeconds.min}/${perfil.normalDelaySeconds.mode}/${perfil.normalDelaySeconds.max}s`,
    `jitter ${(perfil.jitterPercent * 100).toFixed(0)}%`,
    `pausa longa apos ${perfil.longPauseAfterMessages} envios`,
    `limite horario ${perfil.hourlyLimitMessages}`,
    `digitacao ${perfil.typing.charsPerSecond} chars/s, max ${perfil.typing.maxTypingSeconds}s`,
  ].join(" | ");
}

function sortearProximaPausaLonga() {
  return sortearRange(CADENCE_CONFIG.longPauseAfterMessagesRange);
}

function calcularDelayNormal(perfil) {
  const { min, mode, max } = perfil.normalDelaySeconds;
  const baseSeconds = randomTriangular(min, max, mode);
  const jitteredSeconds = applyJitter(
    baseSeconds,
    perfil.jitterPercent,
    perfil.jitterPercent,
  );
  const finalSeconds = clamp(jitteredSeconds, min, max);

  return secondsToMs(finalSeconds);
}

function calcularPausaLonga() {
  const baseSeconds = randomFloat(
    CADENCE_CONFIG.longPauseSecondsRange[0],
    CADENCE_CONFIG.longPauseSecondsRange[1],
  );
  const jitteredSeconds = applyJitter(baseSeconds, 0.05, 0.15);
  const finalSeconds = clamp(
    jitteredSeconds,
    CADENCE_CONFIG.longPauseSecondsRange[0],
    CADENCE_CONFIG.longPauseSecondsRange[1],
  );

  return secondsToMs(finalSeconds);
}

function calcularCooldownHorario() {
  return secondsToMs(
    randomFloat(
      CADENCE_CONFIG.hourlyCooldownSecondsRange[0],
      CADENCE_CONFIG.hourlyCooldownSecondsRange[1],
    ),
  );
}

function calcularBackoffErro() {
  return secondsToMs(
    randomFloat(
      CADENCE_CONFIG.errorBackoffSecondsRange[0],
      CADENCE_CONFIG.errorBackoffSecondsRange[1],
    ),
  );
}

function estimarTempoRestanteSegundos(restante, enviosComSucesso, perfil) {
  const delayNormalMedio =
    (perfil.normalDelaySeconds.min +
      perfil.normalDelaySeconds.mode +
      perfil.normalDelaySeconds.max) /
    3;
  const delayLongoMedio = media(
    CADENCE_CONFIG.longPauseSecondsRange[0],
    CADENCE_CONFIG.longPauseSecondsRange[1],
  );
  const frequenciaPausaLonga = media(
    CADENCE_CONFIG.longPauseAfterMessagesRange[0],
    CADENCE_CONFIG.longPauseAfterMessagesRange[1],
  );

  let total = 0;

  for (let i = 1; i <= restante; i++) {
    const numeroDoEnvio = enviosComSucesso + i;
    total += delayNormalMedio;

    if (numeroDoEnvio % Math.round(frequenciaPausaLonga) === 0) {
      total += delayLongoMedio;
    }
  }

  return total;
}

require("dotenv").config();

const originalConsoleError = console.error;
const originalConsoleLog = console.log;
const originalConsoleWarn = console.warn;
const originalConsoleInfo = console.info;
const originalConsoleDebug = console.debug;
const originalConsoleTrace = console.trace;
const originalStdoutWrite = process.stdout.write.bind(process.stdout);
const originalStderrWrite = process.stderr.write.bind(process.stderr);
let ocultarStreamBaileysAte = 0;

const LOGS_BAILEYS_SENSIVEIS = [
  "Failed to decrypt message",
  "Decrypted message with closed session",
  "Session error",
  "Bad MAC",
  "Closing session",
  "SessionEntry",
  "ephemeralKeyPair",
  "currentRatchet",
  "remoteIdentityKey",
  "messageKeys",
];

// Esses erros ficavam escondidos porque despejam objetos enormes de chaves
// criptograficas. Mas esconder TUDO foi um erro grave: quando o aparelho do
// destinatario nao consegue decifrar, ele pede reenvio e o Baileys manda a
// mensagem de novo (ate maxMsgRetryCount vezes). A pessoa recebe duplicado e
// nada aparecia no log. Agora contamos e registramos uma linha curta.
let problemasDeSessao = 0;

function registrarProblemaDeSessao(texto) {
  problemasDeSessao++;
  const resumo = String(texto).slice(0, 100).replace(/\s+/g, " ");
  originalConsoleLog(`[sessao] problema de criptografia (#${problemasDeSessao}): ${resumo}`);

  if (problemasDeSessao === 3) {
    originalConsoleLog(
      "[sessao] ATENCAO: varios problemas de sessao seguidos. Isso faz o WhatsApp reenviar mensagens e o destinatario receber duplicado. Evite reiniciar o bot com frequencia.",
    );
  }
}

function deveOcultarLogBaileys(args) {
  return args.some((arg) => {
    if (typeof arg === "string") {
      const sensivel = LOGS_BAILEYS_SENSIVEIS.find((texto) => arg.includes(texto));
      if (sensivel) {
        registrarProblemaDeSessao(arg);
        return true;
      }
      return false;
    }

    if (arg && typeof arg === "object") {
      return (
        "_chains" in arg ||
        "currentRatchet" in arg ||
        "indexInfo" in arg ||
        "registrationId" in arg
      );
    }

    return false;
  });
}

function contemLogSensivelBaileys(texto) {
  return LOGS_BAILEYS_SENSIVEIS.some((item) => texto.includes(item));
}

function filtrarWriteStream(originalWrite) {
  return function writeFiltrado(chunk, encoding, callback) {
    const texto = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    const agora = Date.now();

    if (contemLogSensivelBaileys(texto)) {
      ocultarStreamBaileysAte = agora + 1500;
    }

    if (agora < ocultarStreamBaileysAte) {
      if (typeof encoding === "function") {
        encoding();
      } else if (typeof callback === "function") {
        callback();
      }

      return true;
    }

    return originalWrite(chunk, encoding, callback);
  };
}

console.error = (...args) => {
  if (deveOcultarLogBaileys(args))
    return;

  originalConsoleError(...args);
};

console.log = (...args) => {
  if (deveOcultarLogBaileys(args))
    return;

  originalConsoleLog(...args);
};

console.warn = (...args) => {
  if (deveOcultarLogBaileys(args))
    return;

  originalConsoleWarn(...args);
};

console.info = (...args) => {
  if (deveOcultarLogBaileys(args))
    return;

  originalConsoleInfo(...args);
};

console.debug = (...args) => {
  if (deveOcultarLogBaileys(args))
    return;

  originalConsoleDebug(...args);
};

console.trace = (...args) => {
  if (deveOcultarLogBaileys(args))
    return;

  originalConsoleTrace(...args);
};

process.stdout.write = filtrarWriteStream(originalStdoutWrite);
process.stderr.write = filtrarWriteStream(originalStderrWrite);

const duckdb = require("duckdb");

// Caminhos dos bancos
const DW_PATH = process.env.DW_PATH || "data/receitech.duckdb";
const FEEDBACK_PATH =
  process.env.FEEDBACK_DB_PATH || "data/bot_feedback.duckdb";

// Baileys (mantido igual)
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestWaWebVersion,
  DisconnectReason,
  WAMessageStatus,
  generateMessageIDV2,
} = require("@whiskeysockets/baileys");

const P = require("pino");
const qrcode = require("qrcode-terminal");
const { randomUUID } = require("crypto");
const fs = require("fs");
const path = require("path");

const AUTH_DIR = "auth";
const RECONNECT_DELAY_MS = 2000;
const MAX_RECONNECT_ATTEMPTS = 5;

// ========================
// AVISOS NO CELULAR (ntfy)
// ========================

const NTFY_SERVER = process.env.NTFY_SERVER || "https://ntfy.sh";
const NTFY_TOPIC = process.env.NTFY_TOPIC || "";
// O ntfy.sh e um servico publico de terceiros. Com AVISAR_COM_TEXTO=false o
// aviso diz apenas que chegou mensagem de fulano, sem o conteudo, e o texto
// fica so aqui no banco local.
const AVISAR_COM_TEXTO =
  String(process.env.NTFY_INCLUIR_TEXTO || "true").toLowerCase() !== "false";
const LIMITE_TEXTO_AVISO = 250;

function encurtar(texto, limite = LIMITE_TEXTO_AVISO) {
  const limpo = String(texto || "").replace(/\s+/g, " ").trim();
  if (limpo.length <= limite) return limpo;
  return `${limpo.slice(0, limite - 1)}…`;
}

// Nunca lanca erro e nunca trava o fluxo: um aviso que falha nao pode
// impedir o bot de registrar/responder uma mensagem.
//
// Publicamos em JSON de proposito. Mandando titulo pelo cabecalho HTTP os
// acentos chegam quebrados ("Jo�o Gon�alves"), porque cabecalho nao
// carrega UTF-8. Em JSON o nome chega certo.
function avisarCelular(titulo, texto, opcoes = {}) {
  if (!NTFY_TOPIC) return;

  const corpo = {
    topic: NTFY_TOPIC,
    title: titulo,
    message: texto,
  };

  if (opcoes.prioridade) corpo.priority = opcoes.prioridade;
  if (opcoes.tags) corpo.tags = [].concat(opcoes.tags);

  const controlador = new AbortController();
  const timeout = setTimeout(() => controlador.abort(), 10000);

  fetch(`${NTFY_SERVER}/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(corpo),
    signal: controlador.signal,
  })
    .then((resp) => {
      if (!resp.ok) {
        console.log(`[aviso] ntfy respondeu ${resp.status}`);
      }
    })
    .catch((erro) => {
      console.log(`[aviso] falha ao avisar o celular: ${erro?.message || erro}`);
    })
    .finally(() => clearTimeout(timeout));
}
const SERVER_ACK_STATUS = WAMessageStatus?.SERVER_ACK ?? 2;
const SEND_ACK_TIMEOUT_MS = 5000;

let reconnectAttempts = 0;
let restartingConnection = false;
let workerStarted = false;
let processandoRespostas = false;
let envioExclusivo = Promise.resolve();
let activeSock = null;
let activeDw = null;
let activeFeedbackDb = null;
let pararSolicitado = false;
let encerramentoIniciado = false;
let startupEmAndamento = false;
let mensagensRecebidasEmProcessamento = 0;

// Delay que pode ser interrompido cedo quando uma parada e solicitada.
// Usado nas pausas longas da campanha e na espera do worker, para que o
// bot pare rapido quando o supervisor/iPhone pedir, sem interromper um
// envio que ja esta em andamento.
function delayInterrompivel(ms) {
  return new Promise((resolve) => {
    const passo = 250;
    let decorrido = 0;
    const timer = setInterval(() => {
      decorrido += passo;
      if (pararSolicitado || decorrido >= ms) {
        clearInterval(timer);
        resolve();
      }
    }, passo);
  });
}

function solicitarParada(origem) {
  if (pararSolicitado) return;
  pararSolicitado = true;
  console.log(
    `\n[parada] Parada solicitada (${origem}). Encerrando com seguranca apos o envio atual...`,
  );

  // Rede de seguranca: se o encerramento gracioso travar, forca a saida.
  // O prazo precisa acomodar um envio em andamento (com digitacao simulada)
  // mais o reconcile final, que insere um registro por vez.
  // Precisa ser maior que a soma dos prazos internos (30s de startup + 60s
  // de dreno) com folga para o reconcile final.
  setTimeout(() => {
    console.log("[parada] Timeout de encerramento atingido, forcando saida.");
    process.exit(0);
  }, 240000).unref();

  // Se o worker ja esta rodando, ele detecta a flag e chama encerrarBot no
  // ponto seguro do loop. Se nunca chegou a iniciar (ex.: ainda no QR, sem
  // conexao), ninguem chamaria o encerramento: entao disparamos aqui.
  if (!workerStarted) {
    encerrarBot().catch((erro) => {
      console.log("[parada] Erro no encerramento:", erro.message);
      process.exit(1);
    });
  }
}

process.on("SIGINT", () => solicitarParada("SIGINT"));
process.on("SIGTERM", () => solicitarParada("SIGTERM"));

// No Windows nao existem sinais de verdade: um SIGTERM enviado de fora mata
// o processo na hora, sem rodar o encerramento seguro. Por isso o pedido de
// parada oficial e feito por arquivo: quem quiser parar o bot (supervisor,
// atalho do celular ou voce na mao) cria o arquivo e o bot encerra sozinho,
// terminando o envio atual e fechando os bancos direito.
const STOP_FILE = process.env.STOP_FILE || path.join(__dirname, "PARAR.flag");

// ========================
// TROCA POR ARQUIVOS
// ========================
//
// O bot e o unico dono do bot_feedback.duckdb enquanto roda, entao o
// supervisor nao consegue escrever nele para enfileirar uma resposta
// aprovada por voce. A conversa entre os dois acontece por arquivos:
//
//   sugestoes/  -> o BOT escreve. Uma resposta reconhecida esperando seu aval.
//   respostas/  -> o SUPERVISOR escreve. Resposta que voce aprovou, para enviar.
//
const PASTA_SUGESTOES =
  process.env.PASTA_SUGESTOES || path.join(__dirname, "sugestoes");
const PASTA_RESPOSTAS =
  process.env.PASTA_RESPOSTAS || path.join(__dirname, "respostas");

function garantirPasta(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (erro) {
    console.log(`[troca] aviso ao criar ${dir}: ${erro?.message || erro}`);
  }
}

// Grava primeiro num .tmp e so entao renomeia: assim o outro lado nunca le
// um arquivo pela metade.
function gravarJsonAtomico(destino, dados) {
  const temporario = `${destino}.tmp`;
  fs.writeFileSync(temporario, JSON.stringify(dados, null, 2), "utf8");
  fs.renameSync(temporario, destino);
}

// Enquanto o bot roda, ele e o dono exclusivo do banco: ninguem mais
// consegue abrir para ler. Por isso o proprio bot publica aqui um retrato do
// estado da fila, para o supervisor (e o seu celular) mostrarem numeros
// atuais em vez de ficarem cegos justamente durante os envios.
const ARQUIVO_ESTADO =
  process.env.ARQUIVO_ESTADO ||
  path.join(PASTA_SUGESTOES, "..", "estado-fila.json");

async function publicarEstadoDaFila(dw, incluirCandidatos = true) {
  try {
    const fila = await consultarSql(
      dw,
      `SELECT status, count(*) AS qtd
       FROM gold.whatsapp_message_queue GROUP BY status ORDER BY status`,
    );

    const porCampanha = await consultarSql(
      dw,
      `SELECT campaign_id, priority, count(*) AS qtd
       FROM gold.whatsapp_message_queue WHERE status = 'pending'
       GROUP BY 1,2 ORDER BY priority`,
    );

    // Quem exatamente esta na fila. Sem isso, com o bot rodando (e o banco
    // travado), nao havia como saber quem receberia - so os totais.
    const detalhe = await consultarSql(
      dw,
      `SELECT id, campaign_id, priority, phone,
              substr(replace(message_text, chr(10), ' '), 1, 70) AS inicio
       FROM gold.whatsapp_message_queue
       WHERE status = 'pending'
       ORDER BY id ASC`,
    );

    let candidatos = null;
    if (incluirCandidatos) {
      candidatos = await consultarSql(
        dw,
        `SELECT campaign_id, priority, count(*) AS qtd
         FROM gold.v_pending_queue GROUP BY 1,2 ORDER BY priority`,
      );
    }

    const paraNumero = (linhas) =>
      (linhas || []).map((l) => ({
        ...l,
        qtd: Number(l.qtd),
        priority: l.priority === undefined ? undefined : Number(l.priority),
      }));

    let anterior = {};
    if (!incluirCandidatos) {
      try {
        anterior = JSON.parse(fs.readFileSync(ARQUIVO_ESTADO, "utf8"));
      } catch {}
    }

    garantirPasta(path.dirname(ARQUIVO_ESTADO));
    gravarJsonAtomico(ARQUIVO_ESTADO, {
      atualizado_em: new Date().toISOString(),
      bot: "ligado",
      fila_oficial: paraNumero(fila),
      pendentes_por_campanha: paraNumero(porCampanha),
      pendentes_detalhe: paraNumero(detalhe),
      candidatos: candidatos ? paraNumero(candidatos) : anterior.candidatos || null,
    });
  } catch (erro) {
    console.log(`[estado] nao consegui publicar o estado: ${erro?.message || erro}`);
  }
}

// Toda mensagem recebida tambem e anotada aqui, uma por linha. O banco do
// bot fica travado enquanto ele roda, entao este arquivo e o unico jeito de
// alguem de fora (o supervisor, ou eu no chat) ler o que os clientes
// escreveram para propor uma resposta.
const ARQUIVO_RECEBIDAS =
  process.env.ARQUIVO_RECEBIDAS ||
  path.join(PASTA_SUGESTOES, "..", "mensagens-recebidas.jsonl");

function registrarMensagemNoArquivo(dados) {
  try {
    garantirPasta(path.dirname(ARQUIVO_RECEBIDAS));
    fs.appendFileSync(
      ARQUIVO_RECEBIDAS,
      JSON.stringify(dados) + "\n",
      "utf8",
    );
  } catch (erro) {
    console.log(`[troca] falha ao anotar mensagem recebida: ${erro?.message || erro}`);
  }
}

function registrarSugestao(sugestao) {
  try {
    garantirPasta(PASTA_SUGESTOES);
    gravarJsonAtomico(path.join(PASTA_SUGESTOES, `${sugestao.id}.json`), sugestao);
  } catch (erro) {
    console.log(`[troca] falha ao gravar sugestao: ${erro?.message || erro}`);
  }
}

let lendoRespostasAprovadas = false;

// ========================
// CADENCIA COMPARTILHADA
// ========================
//
// Campanha e respostas usam o MESMO perfil e o MESMO contador. Se fossem
// separados, cada um respeitaria o limite por hora sozinho e o total sairia
// no dobro do ritmo, que e justamente o padrao que faz o WhatsApp bloquear.
let perfilCadenciaSessao = null;
const enviosUltimaHoraSessao = [];
let enviosDesdePausaLonga = 0;
let proximaPausaLonga = 0;

function cadenciaDaSessao() {
  if (!perfilCadenciaSessao) {
    perfilCadenciaSessao = criarPerfilCadenciaSessao();
    proximaPausaLonga = perfilCadenciaSessao.longPauseAfterMessages;
    console.log(
      `Perfil de cadencia da sessao: ${descreverPerfilCadencia(perfilCadenciaSessao)}`,
    );
  }

  return perfilCadenciaSessao;
}

function registrarEnvioNaCadencia() {
  enviosUltimaHoraSessao.push(Date.now());
  enviosDesdePausaLonga++;
}

// Pausa que vale para qualquer envio: normal na maioria das vezes, longa a
// cada punhado de mensagens. Retorna false se a janela fechou no meio.
async function pausarEntreEnvios(motivo) {
  const perfil = cadenciaDaSessao();

  if (enviosDesdePausaLonga >= proximaPausaLonga) {
    const pausaLonga = calcularPausaLonga();
    console.log(`Pausa longa apos ${enviosDesdePausaLonga} envios (${motivo})`);
    const continuar = await esperarSeAindaDentroDaJanela(pausaLonga, "Pausa longa");
    if (!continuar) return false;

    enviosDesdePausaLonga = 0;
    proximaPausaLonga = sortearProximaPausaLonga();
    console.log(`Proxima pausa longa apos ${proximaPausaLonga} envios`);
    return true;
  }

  const pausaNormal = calcularDelayNormal(perfil);
  console.log(`Delay sorteado: ${formatDuration(pausaNormal)} (${motivo})`);
  return esperarSeAindaDentroDaJanela(pausaNormal, "Pausa ate a proxima mensagem");
}

// As confirmacoes do proprio opt-out sao a unica excecao a janela de envio:
// quem acabou de pedir para sair precisa da confirmacao na hora, e nao no dia
// seguinte. Elas continuam respeitando digitacao e intervalo.
const REGRAS_URGENTES = new Set(["opt_out", "opt_out_confirmed", "opt_out_cancelled"]);

function respostaEhUrgente(ruleId) {
  return REGRAS_URGENTES.has(String(ruleId || ""));
}

async function processarRespostasAprovadas(sock, feedbackDb) {
  if (pararSolicitado) return;
  if (lendoRespostasAprovadas) return;
  lendoRespostasAprovadas = true;

  try {
    await lerCaixaDeRespostas(sock, feedbackDb);
  } finally {
    lendoRespostasAprovadas = false;
  }
}

async function lerCaixaDeRespostas(sock, feedbackDb) {

  let arquivos;
  try {
    garantirPasta(PASTA_RESPOSTAS);
    arquivos = fs
      .readdirSync(PASTA_RESPOSTAS)
      .filter((n) => n.toLowerCase().endsWith(".json"));
  } catch (erro) {
    console.log(`[troca] aviso ao ler respostas: ${erro?.message || erro}`);
    return;
  }

  // Sem early return: mesmo sem arquivo novo, precisamos passar pelo
  // processarRespostasPendentes no fim, senao uma resposta ja enfileirada
  // (mas ainda nao enviada) esperaria o ciclo lento de 60s.
  for (const arquivo of arquivos) {
    if (pararSolicitado) return;

    // Cada arquivo em seu proprio try: um pedido estragado nao pode
    // bloquear todos os outros que estao esperando para sair.
    try {
      const caminho = path.join(PASTA_RESPOSTAS, arquivo);
      let bruto;

      // Falha de LEITURA e passageira (arquivo em uso, sincronizacao). Nao
      // pode virar descarte: tentamos de novo no proximo ciclo.
      try {
        bruto = fs.readFileSync(caminho, "utf8");
      } catch (erro) {
        console.log(`[troca] nao consegui ler ${arquivo} agora: ${erro?.message || erro}`);
        continue;
      }

      let pedido;
      try {
        // Remove BOM: se o arquivo for aberto e salvo no Bloco de Notas,
        // ele ganha um marcador invisivel que quebra a leitura do JSON.
        pedido = JSON.parse(bruto.replace(/^﻿/, ""));
      } catch (erro) {
        console.log(`[troca] ${arquivo} com conteudo invalido: ${erro?.message || erro}`);
        try {
          fs.renameSync(caminho, `${caminho}.invalido`);
        } catch {}
        avisarCelular(
          "Nao consegui ler uma resposta aprovada",
          `O arquivo ${arquivo} esta ilegivel e nao foi enviado.`,
          { prioridade: 4, tags: "warning" },
        );
        continue;
      }

      const telefone = normalizarNumero(pedido?.telefone || pedido?.phone);
      const texto = String(pedido?.texto || pedido?.message_text || "").trim();

      if (!telefone || !texto) {
        console.log(`[troca] ${arquivo} sem telefone valido ou sem texto.`);
        try {
          fs.renameSync(caminho, `${caminho}.invalido`);
        } catch {}
        avisarCelular(
          "Resposta nao enviada",
          "O numero estava invalido ou o texto vazio. Use DDD + 9 digitos.",
          { prioridade: 4, tags: "warning" },
        );
        continue;
      }

      // Alguem pode ter pedido opt-out DEPOIS que a sugestao foi criada e
      // antes de voce aprovar. Enviar agora seria escrever para quem pediu
      // para parar. Esta checagem so existe aqui: as confirmacoes do proprio
      // opt-out nao passam por esta pasta.
      if (await contatoEmOptOut(feedbackDb, telefone)) {
        console.log(`[troca] ${telefone} esta em opt-out; resposta nao sera enviada.`);
        try {
          fs.renameSync(caminho, `${caminho}.optout`);
        } catch {}
        avisarCelular(
          "Nao enviei essa resposta",
          `${telefone} pediu para parar de receber mensagens. Nada foi enviado.`,
          { prioridade: 4, tags: "no_entry" },
        );
        continue;
      }

      // O id vem de dentro do pedido, nao do nome do arquivo. Assim, se voce
      // aprovar duas vezes (ou o arquivo for duplicado pela sincronizacao do
      // OneDrive), continua sendo o mesmo id e a pessoa recebe UMA mensagem.
      const id = String(
        pedido?.id || `aprovada-${arquivo.replace(/\.json$/i, "")}`,
      );
      const jid = pedido?.jid || `${telefone}@s.whatsapp.net`;

      try {
        await enfileirarRespostaAutomatica(
          feedbackDb,
          jid,
          telefone,
          texto,
          pedido?.origem || "aprovada_por_voce",
          id,
        );

        fs.unlinkSync(caminho);
        console.log(`[troca] resposta aprovada enfileirada para ${telefone}`);
      } catch (erro) {
        console.log(`[troca] falha ao enfileirar ${arquivo}: ${erro?.message || erro}`);
        continue;
      }
    } catch (erro) {
      console.log(`[troca] erro tratando ${arquivo}: ${erro?.message || erro}`);
      continue;
    }
  }

  await processarRespostasPendentes(sock, feedbackDb);
}

// ========================
// PAUSA DE ENVIOS
// ========================
//
// Diferente do PARAR.flag: aqui o bot continua LIGADO e conectado, ouvindo e
// registrando tudo que chega. Ele so nao INICIA novos envios.
//
// Serve para quando voce esta usando o WhatsApp no celular: nada sai por
// baixo da sua conversa, mas nenhuma mensagem recebida se perde.
const PAUSA_FILE = process.env.PAUSA_FILE || path.join(__dirname, "PAUSA.flag");

function enviosPausados() {
  try {
    return fs.existsSync(PAUSA_FILE);
  } catch {
    return false;
  }
}

const INICIO_DO_PROCESSO = Date.now();

function iniciarVigiaDeParada() {
  // Sobra de uma parada anterior deve ser ignorada, senao o bot pararia ao
  // subir. Mas cuidado: o bot leva alguns segundos carregando antes de
  // chegar aqui, e nesse meio tempo voce pode ter pedido para parar. Se
  // apagassemos qualquer arquivo, esse pedido novo seria perdido e o bot
  // continuaria enviando mensagens depois de voce mandar parar.
  // Por isso comparamos a data: arquivo mais novo que o processo e pedido
  // de verdade; mais antigo e sobra.
  try {
    if (fs.existsSync(STOP_FILE)) {
      const modificadoEm = fs.statSync(STOP_FILE).mtimeMs;

      if (modificadoEm >= INICIO_DO_PROCESSO - 1000) {
        try {
          fs.unlinkSync(STOP_FILE);
        } catch {}
        console.log(
          "[parada] Havia um pedido de parada recente na inicializacao. Encerrando.",
        );
        solicitarParada("PARAR.flag presente na inicializacao");
        return;
      }

      fs.unlinkSync(STOP_FILE);
      console.log("[parada] Arquivo de parada antigo removido na inicializacao.");
    }
  } catch (erro) {
    console.log("[parada] Aviso ao limpar arquivo de parada:", erro?.message || erro);
  }

  const timer = setInterval(() => {
    if (pararSolicitado) return;

    try {
      if (!fs.existsSync(STOP_FILE)) return;
    } catch {
      return;
    }

    // Apaga antes de parar para nao sobrar bloqueio para a proxima subida.
    try {
      fs.unlinkSync(STOP_FILE);
    } catch (erro) {
      console.log("[parada] Aviso ao remover arquivo de parada:", erro?.message || erro);
    }

    solicitarParada("arquivo PARAR.flag");
  }, 2000);

  timer.unref();
  console.log(`[parada] Para parar o bot com seguranca, crie o arquivo: ${STOP_FILE}`);
}

function definirConexoesAtivas(dw, feedbackDb) {
  if (dw) {
    activeDw = dw;
  }

  if (feedbackDb) {
    activeFeedbackDb = feedbackDb;
  }
}

// Sempre pegue a conexao por aqui, nunca guarde a de antes numa variavel.
// Quando o WhatsApp derruba e o bot reconecta, o activeSock e trocado por um
// novo. Quem continuasse usando o antigo receberia "Connection Closed" em
// todo envio seguinte, e as mensagens seriam marcadas como falha sem nunca
// terem sido enviadas.
function sockAtivo(reserva) {
  return activeSock || reserva;
}

// Erros de conexao nao sao culpa do destinatario e nao significam que a
// mensagem foi recusada: ela simplesmente nao chegou a sair. Marcar como
// 'failed' faria a pessoa nunca mais entrar na fila.
function ehErroDeConexao(mensagem) {
  const texto = String(mensagem || "").toLowerCase();
  return (
    texto.includes("connection closed") ||
    texto.includes("connection terminated") ||
    texto.includes("connection lost") ||
    texto.includes("not open") ||
    texto.includes("websocket") ||
    texto.includes("stream errored") ||
    texto.includes("timed out")
  );
}

async function obterDwAtual() {
  while (!activeDw) {
    await delay(250);
  }

  return activeDw;
}

async function obterFeedbackDbAtual() {
  while (!activeFeedbackDb) {
    await delay(250);
  }

  return activeFeedbackDb;
}

function carregarRegraJson(fileName) {
  const filePath = path.join(__dirname, "rules", fileName);
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

const optOutRule = carregarRegraJson("opt-out.json");
const regrasAtendimento = [optOutRule, carregarRegraJson("cadastrar-receitas-lote.json")]
  .sort((a, b) => (a.priority || 100) - (b.priority || 100));

function normalizeText(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function hasAny(text, words) {
  return words.some((word) => text.includes(normalizeText(word)));
}

function scoreByGroups(text, groups) {
  return groups.reduce((score, words) => score + (hasAny(text, words) ? 1 : 0), 0);
}

function regraOptOutReconhecida(text) {
  return optOutRule.intentPatterns.some((pattern) =>
    pattern.allGroups.every((words) => hasAny(text, words)),
  );
}

// Trava de seguranca: se a mensagem tem sinal de problema ("travou", "erro",
// "nao consegui"...), a regra nao reconhece. Alguem relatando dificuldade nao
// pode receber uma resposta animada de "claro, vamos la!".
function temSinalDeProblema(rule, normalized) {
  if (!rule.blockWords?.length) return false;
  return hasAny(normalized, rule.blockWords);
}

function regraReconhecida(rule, normalized) {
  if (rule.id === optOutRule.id) {
    return regraOptOutReconhecida(normalized);
  }

  if (temSinalDeProblema(rule, normalized)) {
    return false;
  }

  if (rule.matchGroups) {
    return scoreByGroups(normalized, rule.matchGroups) >= (rule.minimumScore || 1);
  }

  return false;
}

async function findMatchingRule(text) {
  const normalized = normalizeText(text);

  for (const rule of regrasAtendimento) {
    if (!regraReconhecida(rule, normalized)) continue;

    return {
      rule,
      normalized,
      result: {
        text: rule.id === optOutRule.id ? rule.confirmationPrompt : rule.text,
        pendingOptOutConfirmation: rule.id === optOutRule.id,
        // Regras com "respostaAutomatica": false nao enviam sozinhas: o bot
        // avisa voce com a sugestao e so envia depois do seu aval.
        automatica: rule.respostaAutomatica !== false,
      },
    };
  }

  return {
    rule: null,
    normalized,
    result: null,
  };
}

function isOptOutConfirmation(text) {
  return optOutRule.confirmationWords
    .map(normalizeText)
    .includes(normalizeText(text));
}

function isOptOutCancellation(text) {
  return optOutRule.cancellationWords
    .map(normalizeText)
    .includes(normalizeText(text));
}

// ========================
// DUCKDB SETUP
// ========================

function criarConexaoDW() {
  return new Promise((resolve, reject) => {
    const db = new duckdb.Database(DW_PATH, (err) => {
      if (err) reject(err);
      else resolve(db);
    });
  });
}

function fecharConexao(db) {
  if (!db) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    db.close((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function criarConexaoFeedback() {
  return new Promise((resolve, reject) => {
    const db = new duckdb.Database(FEEDBACK_PATH, (err) => {
      if (err) reject(err);
      else resolve(db);
    });
  });
}

function executarSql(db, sql, ...params) {
  return new Promise((resolve, reject) => {
    db.run(sql, ...params, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function consultarSql(db, sql, ...params) {
  return new Promise((resolve, reject) => {
    db.all(sql, ...params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
}

async function inicializarFeedbackDB(db) {
  await executarSql(
    db,
    `
      CREATE TABLE IF NOT EXISTS message_results (
        message_id VARCHAR PRIMARY KEY,
        status VARCHAR,
        sent_at TIMESTAMP,
        error_msg VARCHAR
      )
    `,
  );

  await executarSql(
    db,
    `
      CREATE TABLE IF NOT EXISTS incoming_messages (
        message_key VARCHAR PRIMARY KEY,
        jid VARCHAR,
        phone VARCHAR,
        message_text VARCHAR,
        normalized_text VARCHAR,
        rule_id VARCHAR,
        received_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `,
  );

  await executarSql(
    db,
    `
      CREATE TABLE IF NOT EXISTS auto_reply_queue (
        id VARCHAR PRIMARY KEY,
        jid VARCHAR,
        phone VARCHAR,
        message_text VARCHAR,
        rule_id VARCHAR,
        status VARCHAR,
        attempts INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        sent_at TIMESTAMP,
        error_msg VARCHAR
      )
    `,
  );

  await executarSql(
    db,
    `
      CREATE TABLE IF NOT EXISTS contact_state (
        phone VARCHAR PRIMARY KEY,
        jid VARCHAR,
        campaign_blocked_until TIMESTAMP,
        opt_out_confirmation_pending BOOLEAN DEFAULT FALSE,
        opt_out_pending_since TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `,
  );

  await executarSql(
    db,
    `
      CREATE TABLE IF NOT EXISTS auto_opt_outs (
        phone VARCHAR PRIMARY KEY,
        jid VARCHAR,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        source VARCHAR
      )
    `,
  );
}

// ========================
// LEITURA DA FILA
// ========================

function buscarMensagensPendentes(db) {
  return new Promise((resolve, reject) => {
    db.all(
      `
      SELECT id, campaign_id, user_id, phone, message_text
      FROM gold.whatsapp_message_queue
      WHERE status = 'pending'
      ORDER BY priority ASC, created_at ASC, id ASC
    `,
      (err, rows) => {
        if (err) reject(err);
        else resolve(rows);
      },
    );
  });
}

function contarPendentes(db) {
  return new Promise((resolve, reject) => {
    db.all(
      `
      SELECT COUNT(*) AS total
      FROM gold.whatsapp_message_queue
      WHERE status = 'pending'
    `,
      (err, rows) => {
        if (err) reject(err);
        else resolve(Number(rows?.[0]?.total || 0));
      },
    );
  });
}

// ========================
// REGISTRO DE FEEDBACK
// ========================

function registrarResultado(db, messageId, status, erro = null) {
  return new Promise((resolve, reject) => {
    db.run(
      `
      INSERT OR REPLACE INTO message_results (message_id, status, sent_at, error_msg)
      VALUES (?, ?, CURRENT_TIMESTAMP, ?)
    `,
      messageId,
      status,
      erro,
      (err) => {
        if (err) reject(err);
        else resolve();
      },
    );
  });
}

async function buscarResultadoRegistrado(db, messageId) {
  const rows = await consultarSql(
    db,
    `
      SELECT status, sent_at, error_msg
      FROM message_results
      WHERE message_id = ?
      LIMIT 1
    `,
    messageId,
  );

  return rows?.[0] || null;
}

function formatarTimestampLocal(date) {
  const pad = (value) => String(value).padStart(2, "0");

  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join("-") + " " + [
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join(":");
}

function proximoDiaAs10h() {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  date.setHours(CADENCE_CONFIG.sendingWindow.startHour, 0, 0, 0);
  return date;
}

// O WhatsApp passou a identificar pessoas por "@lid" (um identificador
// interno) alem do antigo "@s.whatsapp.net" (que carrega o telefone).
// Aceitar so o formato antigo fazia o bot DESCARTAR silenciosamente toda
// mensagem recebida - foi exatamente o que aconteceu ate 04/08/2026.
function ehConversaIndividual(jid) {
  if (typeof jid !== "string") return false;
  return jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid");
}

// Descobre o telefone de verdade de quem mandou a mensagem.
//
// Quando o jid vem como "@lid", os digitos NAO sao o telefone: e um id
// interno. O telefone vem em outro campo (remoteJidAlt) ou pode ser
// consultado no mapa que o Baileys mantem.
async function telefoneDeQuemMandou(sock, msg) {
  const jid = msg?.key?.remoteJid;

  // Caminho antigo: o proprio jid ja tem o telefone.
  if (typeof jid === "string" && jid.endsWith("@s.whatsapp.net")) {
    return { telefone: telefoneDoJid(jid), jidParaResposta: jid };
  }

  // Caminho novo: o WhatsApp manda o jid com telefone num campo separado.
  const alt = msg?.key?.remoteJidAlt;
  if (typeof alt === "string" && alt.endsWith("@s.whatsapp.net")) {
    return { telefone: telefoneDoJid(alt), jidParaResposta: alt };
  }

  // Ultimo recurso: perguntar ao Baileys qual telefone corresponde ao lid.
  try {
    const pn = await sock?.signalRepository?.lidMapping?.getPNForLID?.(jid);
    if (typeof pn === "string" && pn.includes("@")) {
      return { telefone: telefoneDoJid(pn), jidParaResposta: pn };
    }
  } catch (erro) {
    console.log(`[lid] nao consegui converter ${jid}: ${erro?.message || erro}`);
  }

  // Sem telefone, mas ainda da para responder pelo proprio jid.
  return { telefone: null, jidParaResposta: jid };
}

// Contas brasileiras registradas antes do 9o digito chegam com 12 digitos
// (55 + DDD + 8) em vez de 13. Quem entrega assim e o proprio WhatsApp, que
// devolve o numero como ele foi registrado. Nao e erro nosso e nao da para
// desligar do nosso lado.
//
// Sem completar aqui, o numero de quem responde nunca casa com o do cadastro
// (silver.profiles, que sempre tem o 9), e o estrago e todo silencioso:
//   - o opt-out e gravado num numero que o envio nunca consulta, entao a
//     pessoa pede para parar e continua recebendo campanha;
//   - o bloqueio "conversou recentemente" tambem nao pega;
//   - uma resposta aprovada por voce e recusada como "numero invalido", por
//     causa dos 13 digitos exigidos em normalizarNumero.
//
// So mexemos em CELULAR: 8 digitos comecando entre 6 e 9. Telefone fixo
// comeca entre 2 e 5 e nao leva o 9, entao fica como esta.
function completarNonoDigitoBrasil(digitos) {
  if (typeof digitos !== "string") return digitos;
  if (digitos.length !== 12 || !digitos.startsWith("55")) return digitos;

  const ddd = digitos.slice(2, 4);
  const local = digitos.slice(4);

  if (!/^[6-9]/.test(local)) return digitos;

  return `55${ddd}9${local}`;
}

// As duas formas do mesmo numero, com e sem o 9. Serve para as consultas:
// registros gravados ANTES desta correcao ficaram sem o 9, e um opt-out
// antigo nao pode deixar de valer so porque agora escrevemos certo.
function variantesDoTelefone(phone) {
  const digitos = String(phone || "").replace(/\D/g, "");
  if (!digitos) return [];

  const variantes = new Set([digitos]);
  const completo = completarNonoDigitoBrasil(digitos);
  variantes.add(completo);

  if (
    completo.length === 13 &&
    completo.startsWith("55") &&
    completo[4] === "9"
  ) {
    variantes.add(`55${completo.slice(2, 4)}${completo.slice(5)}`);
  }

  return [...variantes];
}

function telefoneDoJid(jid) {
  // Cortar tambem no ":". O WhatsApp pode mandar o aparelho junto, como em
  // "5583986875310:12@s.whatsapp.net", e sem isso o "12" virava parte do
  // telefone, gerando um numero que nao existe.
  const digits = String(jid || "")
    .split("@")[0]
    .split(":")[0]
    .replace(/\D/g, "");

  if (!digits) return null;

  return completarNonoDigitoBrasil(digits);
}

function extrairTextoMensagem(msg) {
  const message = msg?.message;
  if (!message) return "";

  const conteudo = message.ephemeralMessage?.message || message;
  return (
    conteudo.conversation ||
    conteudo.extendedTextMessage?.text ||
    conteudo.imageMessage?.caption ||
    conteudo.videoMessage?.caption ||
    conteudo.documentMessage?.caption ||
    ""
  ).trim();
}

async function registrarMensagemRecebida(db, msg, phone, text, normalized, ruleId) {
  await executarSql(
    db,
    `
      INSERT OR REPLACE INTO incoming_messages
        (message_key, jid, phone, message_text, normalized_text, rule_id, received_at)
      VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    `,
    msg.key.id,
    msg.key.remoteJid,
    phone,
    text,
    normalized,
    ruleId,
  );
}

async function bloquearCampanhaAteAmanha(db, phone, jid) {
  const ate = formatarTimestampLocal(proximoDiaAs10h());

  await executarSql(
    db,
    `
      INSERT INTO contact_state
        (phone, jid, campaign_blocked_until, updated_at)
      VALUES (?, ?, ?, now())
      ON CONFLICT (phone) DO UPDATE SET
        jid = excluded.jid,
        campaign_blocked_until = excluded.campaign_blocked_until,
        updated_at = now()
    `,
    phone,
    jid,
    ate,
  );

  return ate;
}

async function campanhaBloqueadaParaContato(db, phone) {
  const variantes = variantesDoTelefone(phone);
  if (!variantes.length) return null;

  const rows = await consultarSql(
    db,
    `
      SELECT campaign_blocked_until
      FROM contact_state
      WHERE phone IN (${variantes.map(() => "?").join(", ")})
        AND campaign_blocked_until IS NOT NULL
        AND campaign_blocked_until > CURRENT_TIMESTAMP
      ORDER BY campaign_blocked_until DESC
    `,
    ...variantes,
  );

  return rows?.[0]?.campaign_blocked_until || null;
}

async function contatoEmOptOut(db, phone) {
  const variantes = variantesDoTelefone(phone);
  if (!variantes.length) return false;

  const rows = await consultarSql(
    db,
    `
      SELECT phone
      FROM auto_opt_outs
      WHERE phone IN (${variantes.map(() => "?").join(", ")})
    `,
    ...variantes,
  );

  return Boolean(rows?.length);
}

async function definirConfirmacaoOptOutPendente(db, phone, jid, pendente) {
  await executarSql(
    db,
    `
      INSERT INTO contact_state
        (phone, jid, opt_out_confirmation_pending, opt_out_pending_since, updated_at)
      VALUES (?, ?, ?, CASE WHEN ? THEN now() ELSE NULL END, now())
      ON CONFLICT (phone) DO UPDATE SET
        jid = excluded.jid,
        opt_out_confirmation_pending = excluded.opt_out_confirmation_pending,
        opt_out_pending_since = excluded.opt_out_pending_since,
        updated_at = now()
    `,
    phone,
    jid,
    pendente,
    pendente,
  );
}

async function confirmacaoOptOutPendente(db, phone) {
  const variantes = variantesDoTelefone(phone);
  if (!variantes.length) return false;

  const rows = await consultarSql(
    db,
    `
      SELECT opt_out_confirmation_pending
      FROM contact_state
      WHERE phone IN (${variantes.map(() => "?").join(", ")})
    `,
    ...variantes,
  );

  return Boolean(rows?.some((r) => r.opt_out_confirmation_pending));
}

async function registrarOptOut(db, phone, jid, source) {
  await executarSql(
    db,
    `
      INSERT OR REPLACE INTO auto_opt_outs (phone, jid, created_at, source)
      VALUES (?, ?, CURRENT_TIMESTAMP, ?)
    `,
    phone,
    jid,
    source,
  );

  await definirConfirmacaoOptOutPendente(db, phone, jid, false);
}

async function enfileirarRespostaAutomatica(db, jid, phone, text, ruleId, idFixo) {
  const id = idFixo || randomUUID();

  // ON CONFLICT DO NOTHING deixa a operacao idempotente: se o mesmo pedido
  // for lido duas vezes (por exemplo, o bot caiu entre enfileirar e apagar o
  // arquivo), a resposta nao e duplicada para a pessoa.
  await executarSql(
    db,
    `
      INSERT INTO auto_reply_queue
        (id, jid, phone, message_text, rule_id, status, attempts, created_at)
      VALUES (?, ?, ?, ?, ?, 'pending', 0, CURRENT_TIMESTAMP)
      ON CONFLICT (id) DO NOTHING
    `,
    id,
    jid,
    phone,
    text,
    ruleId,
  );

  return id;
}

async function buscarRespostasPendentes(db) {
  return consultarSql(
    db,
    `
      SELECT id, jid, phone, message_text, rule_id, attempts
      FROM auto_reply_queue
      WHERE status = 'pending'
      ORDER BY created_at ASC, id ASC
    `,
  );
}

async function marcarRespostaEnviada(db, id) {
  await executarSql(
    db,
    `
      UPDATE auto_reply_queue
      SET status = 'sent', sent_at = CURRENT_TIMESTAMP, error_msg = NULL
      WHERE id = ?
    `,
    id,
  );
}

async function registrarFalhaResposta(db, id, erro, attempts) {
  const status = attempts >= 2 ? "failed" : "pending";

  await executarSql(
    db,
    `
      UPDATE auto_reply_queue
      SET status = ?, attempts = attempts + 1, error_msg = ?
      WHERE id = ?
    `,
    status,
    erro,
    id,
  );
}


async function reconciliarFeedbackNoDw(dw, feedbackDb) {
  const resultados = await consultarSql(
    feedbackDb,
    `
      SELECT message_id, status, sent_at, error_msg
      FROM message_results
    `,
  );

  if (!resultados.length) {
    console.log("[reconcile] bot_feedback sem resultados para sincronizar.");
    return;
  }

  for (const resultado of resultados) {
    await executarSql(
      dw,
      `
        INSERT OR REPLACE INTO gold.whatsapp_message_log
          (message_id, status, sent_at, error_msg)
        VALUES (?, ?, ?, ?)
      `,
      resultado.message_id,
      resultado.status,
      resultado.sent_at,
      resultado.error_msg,
    );
  }

  await executarSql(
    dw,
    `
      UPDATE gold.whatsapp_message_queue
      SET status = log.status
      FROM gold.whatsapp_message_log log
      WHERE gold.whatsapp_message_queue.id = log.message_id
        AND gold.whatsapp_message_queue.status = 'pending'
    `,
  );

  console.log(
    `[reconcile] sincronizacao interna concluida (${resultados.length} resultados).`,
  );
}



function dentroDaJanelaDeEnvio() {
  const agora = new Date();
  const hora = agora.getHours();

  // permite de 10:00 até antes de 22:00
  return (
    hora >= CADENCE_CONFIG.sendingWindow.startHour &&
    hora < CADENCE_CONFIG.sendingWindow.endHour
  );
}

async function esperarSeAindaDentroDaJanela(ms, motivo) {
  console.log(`${motivo}: aguardando ${formatDuration(ms)}`);
  await delayInterrompivel(ms);

  if (pararSolicitado) {
    console.log("Parada solicitada: interrompendo a pausa da campanha.");
    return false;
  }

  if (!dentroDaJanelaDeEnvio()) {
    console.log(
      `Janela de envio encerrada (${CADENCE_CONFIG.sendingWindow.startHour}h as ${CADENCE_CONFIG.sendingWindow.endHour}h). Campanha pausada, bot continua ouvindo respostas.`,
    );
    return false;
  }

  return true;
}

function limparEnviosAntigos(timestamps, agoraMs) {
  const umaHoraMs = 60 * 60 * 1000;

  while (timestamps.length && agoraMs - timestamps[0] >= umaHoraMs) {
    timestamps.shift();
  }
}

async function aplicarCooldownHorarioSeNecessario(perfil, timestamps) {
  while (true) {
    const agoraMs = Date.now();
    limparEnviosAntigos(timestamps, agoraMs);

    if (timestamps.length < perfil.hourlyLimitMessages) {
      return;
    }

    const cooldown = calcularCooldownHorario();
    console.log(
      `Limite horario da sessao atingido (${timestamps.length}/${perfil.hourlyLimitMessages} envios na ultima hora).`,
    );
    const continuar = await esperarSeAindaDentroDaJanela(
      cooldown,
      "Cooldown horario",
    );

    if (!continuar) {
      return false;
    }
  }
}

function calcularTempoDigitacao(texto, perfil) {
  const tamanhoTexto = String(texto || "").length;
  const baseSeconds = tamanhoTexto / perfil.typing.charsPerSecond;
  const jitteredSeconds = applyJitter(
    baseSeconds,
    perfil.typing.jitterPercent,
    perfil.typing.jitterPercent,
  );
  let finalSeconds = jitteredSeconds;

  if (finalSeconds > perfil.typing.maxTypingSeconds) {
    finalSeconds = randomFloat(
      Math.max(perfil.typing.minTypingSeconds, perfil.typing.maxTypingSeconds * 0.72),
      perfil.typing.maxTypingSeconds,
    );
  }

  finalSeconds = clamp(
    finalSeconds,
    perfil.typing.minTypingSeconds,
    perfil.typing.maxTypingSeconds,
  );

  return secondsToMs(finalSeconds);
}

async function simularDigitacao(sock, jid, texto, perfil) {
  try {
    const antesMs = secondsToMs(
      randomFloat(
        perfil.typing.beforeTypingSeconds[0],
        perfil.typing.beforeTypingSeconds[1],
      ),
    );
    const digitandoMs = calcularTempoDigitacao(texto, perfil);
    const depoisMs = secondsToMs(
      randomFloat(
        perfil.typing.afterTypingSeconds[0],
        perfil.typing.afterTypingSeconds[1],
      ),
    );

    console.log(
      `Presenca de digitacao: antes ${formatDuration(antesMs)}, digitando ${formatDuration(digitandoMs)}, depois ${formatDuration(depoisMs)}`,
    );
    await delay(antesMs);
    await sock.sendPresenceUpdate("composing", jid);
    await delay(digitandoMs);
    await sock.sendPresenceUpdate("paused", jid);
    await delay(depoisMs);
  } catch (erro) {
    console.log(
      "Aviso: nao foi possivel enviar presenca de digitacao:",
      erro.message,
    );
  }
}

function chaveMensagemIgual(a, b) {
  return (
    a?.id &&
    b?.id &&
    a.id === b.id &&
    a.remoteJid === b.remoteJid &&
    a.fromMe === b.fromMe
  );
}

function criarMonitorAckMensagem(sock, key, timeoutMs = SEND_ACK_TIMEOUT_MS) {
  let finalizado = false;
  let timeout = null;
  let onUpdate = null;

  const cleanup = () => {
    if (finalizado) return;
    finalizado = true;
    clearTimeout(timeout);
    sock.ev.off("messages.update", onUpdate);
  };

  const promise = new Promise((resolve, reject) => {
    if (!key?.id) {
      reject(new Error("sendMessage_sem_message_id"));
      return;
    }

    timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`send_ack_timeout_${timeoutMs}ms`));
    }, timeoutMs);

    onUpdate = (updates) => {
      for (const item of updates || []) {
        if (!chaveMensagemIgual(item.key, key)) {
          continue;
        }

        const status = item.update?.status;
        console.log(`ACK da mensagem ${key.id}: status ${status}`);

        if (status >= SERVER_ACK_STATUS) {
          cleanup();
          resolve(status);
          return;
        }
      }
    };

    sock.ev.on("messages.update", onUpdate);
  });

  return {
    promise,
    cancel: cleanup,
  };
}

async function observarAckMensagem(mensagemEnviada, monitorAck) {
  const statusInicial = mensagemEnviada?.status;
  const key = mensagemEnviada?.key;

  console.log(
    `Mensagem enviada para socket: id=${key?.id}, jid=${key?.remoteJid}, status_inicial=${statusInicial ?? "sem_status"}`,
  );

  if (!key?.id) {
    throw new Error("sendMessage_sem_message_id");
  }

  if (statusInicial >= SERVER_ACK_STATUS) {
    console.log(`ACK da mensagem ${key.id}: status ${statusInicial}`);
    monitorAck?.cancel();
    return statusInicial;
  }

  try {
    return await monitorAck.promise;
  } catch (erro) {
    console.log(
      `Aviso: ACK nao observado para ${key.id} em ${formatDuration(SEND_ACK_TIMEOUT_MS)} (${erro.message}). Mantendo como enviado porque o WhatsApp aceitou o envio no socket.`,
    );
    return statusInicial;
  }
}

// Modo simulacao: com MODO_SIMULACAO=true o bot faz tudo (conecta, decide
// quem receberia, simula digitacao) mas NAO envia nada de verdade. Serve
// para testar sem risco de escrever para um cliente por engano.
const MODO_SIMULACAO =
  String(process.env.MODO_SIMULACAO || "").toLowerCase() === "true";

async function enviarMensagemComConfirmacao(sock, jid, conteudo) {
  if (MODO_SIMULACAO) {
    console.log(
      `[SIMULACAO] Nada foi enviado. Para ${jid} iria: "${primeirasFrases(conteudo?.text, 2)}"`,
    );
    return {
      key: { id: `simulado-${randomUUID()}`, remoteJid: jid, fromMe: true },
      status: SERVER_ACK_STATUS,
    };
  }

  const messageId = generateMessageIDV2(sock.user?.id);
  const keyEsperada = {
    id: messageId,
    remoteJid: jid,
    fromMe: true,
  };
  const monitorAck = criarMonitorAckMensagem(sock, keyEsperada);

  try {
    const mensagemEnviada = await sock.sendMessage(jid, conteudo, {
      messageId,
    });
    await observarAckMensagem(mensagemEnviada, monitorAck);
    return mensagemEnviada;
  } catch (erro) {
    monitorAck.cancel();
    throw erro;
  }
}

async function executarComEnvioExclusivo(fn) {
  const anterior = envioExclusivo.catch(() => {});
  let liberar;

  envioExclusivo = new Promise((resolve) => {
    liberar = resolve;
  });

  await anterior;

  try {
    return await fn();
  } finally {
    liberar();
  }
}

function criarPerfilRespostaAutomatica() {
  return {
    typing: {
      charsPerSecond: randomFloat(9, 17),
      beforeTypingSeconds: [0.3, 1.4],
      afterTypingSeconds: [0.2, 0.8],
      minTypingSeconds: 1,
      maxTypingSeconds: 8,
      jitterPercent: 0.2,
    },
  };
}

async function processarRespostasPendentes(sock, feedbackDb) {
  if (processandoRespostas) return;
  if (pararSolicitado) return;
  processandoRespostas = true;

  try {
    while (true) {
      if (pararSolicitado) return;

      const respostas = await buscarRespostasPendentes(feedbackDb);
      if (!respostas.length) return;

      for (const resposta of respostas) {
        // Nao iniciar um novo envio depois do pedido de parada. A resposta
        // continua 'pending' e sai na proxima subida do bot, sem duplicar.
        if (pararSolicitado) {
          console.log(
            "[parada] Respostas automaticas pausadas; restantes ficam pendentes.",
          );
          return;
        }

        const urgente = respostaEhUrgente(resposta.rule_id);

        // Com os envios pausados (voce no WhatsApp), NADA sai - nem a
        // confirmacao de opt-out. Voce foi explicita: nenhuma mensagem pode
        // sair enquanto voce estiver no aplicativo. A resposta fica pendente
        // e sai assim que voce sair.
        if (enviosPausados()) {
          console.log(
            `Envios pausados: resposta ${resposta.id} fica pendente ate voce sair do WhatsApp.`,
          );
          return;
        }

        // Mesma janela de envio da campanha. So a confirmacao de opt-out
        // escapa, porque segurar um "pronto, nao te mando mais" ate o dia
        // seguinte seria pior para a pessoa que pediu.
        if (!urgente && !dentroDaJanelaDeEnvio()) {
          console.log(
            `Fora da janela de envio (${CADENCE_CONFIG.sendingWindow.startHour}h-${CADENCE_CONFIG.sendingWindow.endHour}h): resposta ${resposta.id} fica pendente para a proxima janela.`,
          );
          return;
        }

        // Mesmo limite por hora da campanha, usando o contador compartilhado.
        if (!urgente) {
          const podeSeguir = await aplicarCooldownHorarioSeNecessario(
            cadenciaDaSessao(),
            enviosUltimaHoraSessao,
          );

          if (podeSeguir === false) return;
        }

        try {
          console.log(
            `Enviando resposta automatica ${resposta.id} (${resposta.rule_id}) para ${resposta.phone}`,
          );

          let abortadaPorPausa = false;

          await executarComEnvioExclusivo(async () => {
            const atual = sockAtivo(sock);

            if (enviosPausados()) {
              abortadaPorPausa = true;
              return;
            }

            await simularDigitacao(
              atual,
              resposta.jid,
              resposta.message_text,
              criarPerfilRespostaAutomatica(),
            );

            // De novo depois da digitacao: voce pode ter aberto o WhatsApp
            // nesses segundos.
            if (enviosPausados()) {
              abortadaPorPausa = true;
              return;
            }

            await enviarMensagemComConfirmacao(atual, resposta.jid, {
              text: resposta.message_text,
            });
          });

          if (abortadaPorPausa) {
            console.log(
              `Envios pausados no ultimo instante: resposta ${resposta.id} NAO foi enviada, continua pendente.`,
            );
            return;
          }

          registrarEnvioNaCadencia();

          await marcarRespostaEnviada(feedbackDb, resposta.id);
          console.log(`Resposta automatica enviada: ${resposta.id}`);

          // O titulo precisa dizer a verdade: chamar de "resposta automatica"
          // algo que voce aprovou faria parecer que o bot agiu sozinho.
          const foiAprovadaPorVoce =
            String(resposta.rule_id || "").startsWith("aprovada") ||
            resposta.rule_id === "resposta_manual";

          const titulo = foiAprovadaPorVoce
            ? "Enviei a resposta que voce aprovou"
            : `Bot respondeu sozinho (${resposta.rule_id})`;

          avisarCelular(
            titulo,
            AVISAR_COM_TEXTO
              ? `Para ${resposta.phone}:\n\n${encurtar(resposta.message_text)}`
              : `Mensagem enviada para ${resposta.phone}.`,
            { tags: foiAprovadaPorVoce ? "white_check_mark" : "robot" },
          );

          // Intervalo antes da proxima. Sem isso, aprovar 20 respostas de uma
          // vez dispararia as 20 quase juntas, que e exatamente o padrao de
          // rajada que faz o WhatsApp bloquear o numero.
          if (respostas.length > 1 || (await temMaisRespostas(feedbackDb))) {
            const continuar = await pausarEntreEnvios("resposta");
            if (!continuar) return;
          }
        } catch (erro) {
          console.log("Erro ao enviar resposta automatica:", erro.message);

          if (ehErroDeConexao(erro.message)) {
            // Queda de conexao nao pode gastar tentativa: a resposta fica
            // pendente e sai quando a conexao voltar.
            console.log(
              "Conexao caiu; a resposta continua pendente para a proxima tentativa.",
            );
            return;
          }

          await registrarFalhaResposta(
            feedbackDb,
            resposta.id,
            erro.message,
            Number(resposta.attempts || 0),
          );

          // Sem aviso, uma resposta que falhou some em silencio depois de
          // voce ter ouvido "vai enviar em instantes".
          const tentativas = Number(resposta.attempts || 0) + 1;
          if (tentativas >= 3) {
            avisarCelular(
              "Nao consegui enviar uma resposta",
              `Para ${resposta.phone}. Motivo: ${erro.message}. Vale reenviar na mao.`,
              { prioridade: 4, tags: "warning" },
            );
          }
        }
      }
    }
  } finally {
    processandoRespostas = false;
  }
}

async function temMaisRespostas(feedbackDb) {
  try {
    const linhas = await consultarSql(
      feedbackDb,
      "SELECT count(*) AS n FROM auto_reply_queue WHERE status = 'pending'",
    );
    return Number(linhas?.[0]?.n || 0) > 0;
  } catch {
    return false;
  }
}

// Importante: esta funcao NAO pode ser bloqueada durante o encerramento.
// O Baileys confirma o recebimento para o WhatsApp antes de entregar a
// mensagem aqui, entao o que for descartado nao volta. Se ignorassemos
// mensagens durante a parada, um pedido de "PARE" poderia se perder e a
// pessoa voltaria a receber campanha. Registramos tudo normalmente; quem
// segura o envio da resposta e o processarRespostasPendentes, que deixa a
// resposta como 'pending' para sair na proxima subida do bot.
async function lidarComMensagemRecebida(sock, feedbackDb, msg) {
  if (msg.key.fromMe) return;

  const jidOriginal = msg.key.remoteJid;

  if (!ehConversaIndividual(jidOriginal)) {
    // Grupos, status e canais entram aqui. Registramos no log para que um
    // descarte nunca mais passe despercebido, como aconteceu com o "@lid".
    console.log(`[recebida] ignorada (nao e conversa individual): ${jidOriginal}`);
    return;
  }

  const text = extrairTextoMensagem(msg);
  if (!text) return;

  const { telefone: phone, jidParaResposta } = await telefoneDeQuemMandou(sock, msg);
  const jid = jidParaResposta || jidOriginal;

  if (!phone) {
    // Sem telefone nao da para cruzar com o cadastro nem aplicar opt-out,
    // mas a mensagem NAO pode ser perdida: avisamos assim mesmo.
    console.log(`[recebida] sem telefone identificado para ${jidOriginal}`);

    registrarMensagemNoArquivo({
      quando: new Date().toISOString(),
      nome: msg.pushName || null,
      telefone: null,
      jid: jidOriginal,
      texto: text,
    });

    avisarCelular(
      `Mensagem de ${msg.pushName || "contato sem nome"}`,
      AVISAR_COM_TEXTO ? encurtar(text) : "Chegou uma mensagem nova.",
      { tags: "envelope" },
    );
    return;
  }

  // Voce quer ser avisada de TODA mensagem que chegar. O aviso sai antes de
  // qualquer processamento, para nao depender do resto dar certo.
  const quemMandou = msg.pushName ? `${msg.pushName} (${phone})` : phone;

  console.log(`[recebida] ${quemMandou}: "${encurtar(text, 120)}"`);

  registrarMensagemNoArquivo({
    quando: new Date().toISOString(),
    nome: msg.pushName || null,
    telefone: phone,
    jid,
    texto: text,
  });

  avisarCelular(
    `Mensagem de ${quemMandou}`,
    AVISAR_COM_TEXTO
      ? encurtar(text)
      : "Chegou uma mensagem nova. Abra o painel para ler.",
    { tags: "envelope" },
  );

  const normalized = normalizeText(text);
  await bloquearCampanhaAteAmanha(feedbackDb, phone, jid);

  if (await confirmacaoOptOutPendente(feedbackDb, phone)) {
    if (isOptOutConfirmation(normalized)) {
      await registrarOptOut(feedbackDb, phone, jid, "auto_reply_confirmation");
      await registrarMensagemRecebida(
        feedbackDb,
        msg,
        phone,
        text,
        normalized,
        "opt_out_confirmed",
      );
      await enfileirarRespostaAutomatica(
        feedbackDb,
        jid,
        phone,
        optOutRule.confirmationText,
        "opt_out_confirmed",
      );
      await processarRespostasPendentes(sock, feedbackDb);
      return;
    }

    if (isOptOutCancellation(normalized)) {
      await definirConfirmacaoOptOutPendente(feedbackDb, phone, jid, false);
      await registrarMensagemRecebida(
        feedbackDb,
        msg,
        phone,
        text,
        normalized,
        "opt_out_cancelled",
      );
      await enfileirarRespostaAutomatica(
        feedbackDb,
        jid,
        phone,
        optOutRule.cancellationText,
        "opt_out_cancelled",
      );
      await processarRespostasPendentes(sock, feedbackDb);
      return;
    }
  }

  const match = await findMatchingRule(text);
  await registrarMensagemRecebida(
    feedbackDb,
    msg,
    phone,
    text,
    match.normalized,
    match.rule?.id || null,
  );

  if (!match.rule || !match.result?.text) {
    return;
  }

  // Regra que nao responde sozinha: apenas te avisamos com a sugestao de
  // texto. Nada e enviado ate voce aprovar.
  if (match.result.automatica === false) {
    console.log(
      `Mensagem reconhecida pela regra ${match.rule.id}, mas ela nao responde sozinha. Aguardando seu aval.`,
    );

    registrarSugestao({
      id: `${Date.now()}-${randomUUID().slice(0, 8)}`,
      regra: match.rule.id,
      nome: msg.pushName || null,
      telefone: phone,
      jid,
      recebido: text,
      sugestao: match.result.text,
      quando: new Date().toISOString(),
    });

    avisarCelular(
      `Sugestao de resposta (${match.rule.id})`,
      AVISAR_COM_TEXTO
        ? `${quemMandou} escreveu:\n"${encurtar(text, 150)}"\n\nSugestao de resposta:\n${encurtar(match.result.text, 300)}\n\nNada foi enviado. Aprove para o bot responder.`
        : `Detectei um pedido que combina com a regra ${match.rule.id}. Nada foi enviado; abra o painel para aprovar.`,
      { tags: "raising_hand", prioridade: 4 },
    );

    return;
  }

  if (match.result.pendingOptOutConfirmation) {
    await definirConfirmacaoOptOutPendente(feedbackDb, phone, jid, true);
  }

  await enfileirarRespostaAutomatica(
    feedbackDb,
    jid,
    phone,
    match.result.text,
    match.rule.id,
  );

  console.log(
    `Mensagem recebida reconhecida pela regra ${match.rule.id}. Resposta prioritaria enfileirada.`,
  );
  await processarRespostasPendentes(sock, feedbackDb);
}

async function verificarNumeroWhatsApp(sock, numeroNormalizado) {
  const resultado = await sock.onWhatsApp(numeroNormalizado);
  const contato = resultado?.[0];

  if (!contato?.exists) {
    return null;
  }

  return contato.jid || `${numeroNormalizado}@s.whatsapp.net`;
}

function contarEnviosUltimos7Dias(dw, userId) {
  return new Promise((resolve, reject) => {
    const query = `
      SELECT COUNT(*) AS total
      FROM gold.whatsapp_message_log l
      JOIN gold.whatsapp_message_queue q
        ON q.id = l.message_id
      WHERE l.status = 'sent'
        AND q.user_id = ?
        AND l.sent_at >= NOW() - INTERVAL '7 days'
    `;

    dw.all(query, userId, (err, rows) => {
      if (err) {
        reject(err);
        return;
      }

      resolve(Number(rows?.[0]?.total || 0));
    });
  });
}

// Intervalo minimo entre campanhas para a MESMA PESSOA.
//
// Conta por TELEFONE, e nao por user_id, porque a mesma pessoa pode ter dois
// cadastros com o mesmo numero: em 07/08/2026 alguem recebeu o welcome as
// 10h22 e o "sem receita" as 16h14 do mesmo dia, um por cadastro. Pelas
// regras antigas isso era permitido (o limite semanal e por user_id), mas na
// ponta e a mesma pessoa recebendo duas abordagens em seis horas.
const HORAS_ENTRE_CAMPANHAS = (() => {
  const bruto = Number(process.env.HORAS_MINIMAS_ENTRE_CAMPANHAS);
  if (!Number.isFinite(bruto) || bruto < 0) return 24;
  return bruto;
})();

// Normalizado dos dois lados: na fila o telefone esta com mascara
// ("(81) 99734-4820") e aqui ele chega so com digitos ("5581997344820").
const MESMO_TELEFONE = `
        regexp_replace(regexp_replace(q.phone, '^55', ''), '[^0-9]', '', 'g')
        = regexp_replace(regexp_replace(?, '^55', ''), '[^0-9]', '', 'g')`;

function campanhaRecenteParaTelefone(dw, telefone) {
  return new Promise((resolve, reject) => {
    if (HORAS_ENTRE_CAMPANHAS <= 0) {
      resolve(null);
      return;
    }

    // O log do DW fica alguns minutos atras do que acabou de sair, porque so
    // e atualizado no reconcile. Quem cobre a rodada atual e o
    // telefonesAtendidosNaSessao, logo abaixo desta checagem.
    const query = `
      SELECT CAST(MAX(l.sent_at) AS VARCHAR) AS ultimo
      FROM gold.whatsapp_message_log l
      JOIN gold.whatsapp_message_queue q
        ON q.id = l.message_id
      WHERE l.status = 'sent'
        AND l.sent_at >= NOW() - (INTERVAL '1 hour' * ${HORAS_ENTRE_CAMPANHAS})
        AND ${MESMO_TELEFONE}
    `;

    dw.all(query, telefone, (err, rows) => {
      if (err) {
        reject(err);
        return;
      }

      resolve(rows?.[0]?.ultimo || null);
    });
  });
}

// ========================
// NORMALIZAÇÃO DE TELEFONE
// ========================

function normalizarNumero(phone) {
  if (!phone) return null;

  let digits = phone.replace(/\D/g, "");

  // remove 55 se já tiver
  if (digits.startsWith("55")) {
    digits = digits.slice(2);
  }

  // precisa ter DDD + número
  if (digits.length < 10) return null;

  // força padrão Brasil
  const numeroFinal = "55" + digits;

  // garante exatamente 13 dígitos
  if (numeroFinal.length !== 13) return null;

  return numeroFinal;
}

// ========================
// BOT PRINCIPAL
// ========================

async function startBot() {
  console.log("1. Iniciando bot");

  if (MODO_SIMULACAO) {
    console.log(
      "*** MODO SIMULACAO LIGADO: nenhuma mensagem sera enviada de verdade. ***",
    );
  }

  iniciarVigiaDeParada();

  const dw = await criarConexaoDW();
  const feedbackDb = await criarConexaoFeedback();

  await inicializarFeedbackDB(feedbackDb);
  definirConexoesAtivas(dw, feedbackDb);

  console.log("Rodando reconcile interno antes de iniciar a fila...");

  startupEmAndamento = true;

  try {
    await reconciliarFeedbackNoDw(dw, feedbackDb);
    console.log("Reconcile inicial concluido.");
  } catch (erro) {
    startupEmAndamento = false;

    // Se ja pedimos parada, o encerramento esta fechando os bancos por
    // baixo deste reconcile: isso e esperado, nao e falha de verdade.
    if (pararSolicitado) {
      console.log("[parada] Reconcile inicial interrompido pelo encerramento.");
      return;
    }

    console.log("Erro no reconcile inicial:", erro.message);
    console.log("Bot nao sera iniciado para evitar envio com fila desatualizada.");
    await Promise.all([
      fecharConexao(dw).catch(() => {}),
      fecharConexao(feedbackDb).catch(() => {}),
    ]);
    process.exit(1);
  }

  startupEmAndamento = false;

  if (pararSolicitado) {
    console.log("[parada] Parada pedida antes de conectar; nao vou conectar.");
    return;
  }

  await conectarWhatsApp(dw, feedbackDb);
}

async function conectarWhatsApp(dw, feedbackDb) {
  if (pararSolicitado) {
    console.log("[parada] Conexao cancelada porque o bot esta encerrando.");
    return;
  }

  restartingConnection = false;
  definirConexoesAtivas(dw, feedbackDb);

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  const { version } = await fetchLatestWaWebVersion();

  const sock = makeWASocket({
    auth: state,
    version,
    logger: P({ level: "silent" }),
    browser: ["Chrome (Linux)", "", ""],
    // O padrao do Baileys e 5. Quando o aparelho do destinatario nao
    // consegue decifrar, ele pede reenvio e o Baileys manda de novo, ate
    // esse limite - e a pessoa recebe a MESMA mensagem varias vezes.
    // Aconteceu em 05/08/2026: uma cliente recebeu 3 copias depois de o bot
    // ser reiniciado 26 vezes no mesmo dia.
    // 1 mantem a proteceo para uma falha isolada de rede, sem virar enxurrada.
    maxMsgRetryCount: 1,
  });
  activeSock = sock;

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("messages.upsert", async ({ messages }) => {
    for (const msg of messages || []) {
      // Contamos as mensagens em processamento para que o encerramento
      // espere elas terminarem antes de fechar os bancos.
      mensagensRecebidasEmProcessamento++;
      obterFeedbackDbAtual()
        .then((db) => lidarComMensagemRecebida(sock, db, msg))
        .catch((erro) => {
          console.log("Erro ao processar mensagem recebida:", erro?.message || erro);
        })
        .finally(() => {
          mensagensRecebidasEmProcessamento--;
        });
    }
  });

  sock.ev.on("connection.update", async (update) => {
    const { connection, qr, isNewLogin, lastDisconnect } = update;

    if (qr) {
      console.log("Escaneie o QR:");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "open") {
      if (pararSolicitado) {
        console.log("[parada] Conexao abriu durante o encerramento; ignorando.");
        return;
      }

      reconnectAttempts = 0;
      console.log("WhatsApp conectado!");

      if (!workerStarted) {
        workerStarted = true;
        iniciarWorker(sock, dw, feedbackDb);
      }
    }

    if (connection === "close") {
      if (pararSolicitado) {
        console.log("[parada] Conexao fechada durante o encerramento.");
        return;
      }

      console.log("Conexão fechada:", lastDisconnect?.error?.message);
      const erro = lastDisconnect?.error;
      const mensagemErro = erro?.message || "sem mensagem";
      const statusCode = erro?.output?.statusCode;
      const ehConflito = mensagemErro.toLowerCase().includes("conflict");
      const precisaReiniciarLogin =
        mensagemErro === "Stream Errored (restart required)" ||
        mensagemErro.includes("restart required") ||
        isNewLogin;

      if (ehConflito) {
        console.log(
          "Conflito de sessao detectado. Nao apague a pasta 'auth'. Feche outras janelas do WhatsApp Web/Desktop ou outros bots e rode novamente.",
        );
        process.exit(1);
      }

      if (statusCode === DisconnectReason.loggedOut) {
        console.log(
          `Sessao encerrada pelo WhatsApp. Apague a pasta '${AUTH_DIR}' e rode o bot novamente para gerar um novo QR.`,
        );
        process.exit(1);
      }

      if (precisaReiniciarLogin) {
        console.log("Reiniciando conexao para finalizar autenticacao...");
      }

      reiniciarConexao(sock);
    }
  });
}

startBot().catch((erro) => {
  // Se ja estamos encerrando, falhas de inicializacao sao consequencia da
  // parada, nao um crash: sair com 0 para o supervisor nao achar que quebrou.
  if (pararSolicitado) {
    console.log("[parada] Inicializacao interrompida pelo encerramento.");
    process.exit(0);
  }

  console.log("Erro fatal ao iniciar o bot:", erro?.message || erro);
  process.exit(1);
});

function reiniciarConexao(sock) {
  if (pararSolicitado) {
    console.log("[parada] Reconexao ignorada porque o bot esta encerrando.");
    return;
  }

  if (restartingConnection) return;

  restartingConnection = true;
  reconnectAttempts++;

  if (reconnectAttempts > MAX_RECONNECT_ATTEMPTS) {
    console.log(
      `Limite de ${MAX_RECONNECT_ATTEMPTS} tentativas de reconexao atingido.`,
    );
    process.exit(1);
  }

  try {
    sock.ev.removeAllListeners("connection.update");
    sock.ev.removeAllListeners("creds.update");
    sock.ev.removeAllListeners("messages.upsert");
    sock.ws?.close();
  } catch (erro) {
    console.log("Aviso ao fechar socket anterior:", erro.message);
  }

  setTimeout(() => {
    // O timer pode ter sido armado logo antes do pedido de parada.
    if (pararSolicitado) {
      console.log("[parada] Reconexao agendada cancelada pelo encerramento.");
      return;
    }

    Promise.all([obterDwAtual(), obterFeedbackDbAtual()])
      .then(([dw, feedbackDb]) => conectarWhatsApp(dw, feedbackDb))
      .catch((erro) => {
        restartingConnection = false;
        console.log("Erro ao reiniciar conexao:", erro.message);
        reiniciarConexao(sock);
      });
  }, RECONNECT_DELAY_MS);
}

// ========================
// WORKER
// ========================

async function processarFila(sock, dw, feedbackDb) {
  // Perfil e contador compartilhados com as respostas, para que o ritmo
  // total do numero respeite os limites, e nao cada fluxo isoladamente.
  const perfilCadencia = cadenciaDaSessao();
  const enviosUltimaHora = enviosUltimaHoraSessao;

  const totalFila = await contarPendentes(dw);
  console.log(`Fila total: ${totalFila} mensagens`);

  if (enviosPausados()) {
    console.log(
      "Envios pausados (voce esta usando o WhatsApp). O bot continua ouvindo; a fila espera.",
    );
    return false;
  }

  if (!dentroDaJanelaDeEnvio()) {
    console.log(
      `Fora da janela de envio (${CADENCE_CONFIG.sendingWindow.startHour}h as ${CADENCE_CONFIG.sendingWindow.endHour}h). Campanha aguardara a proxima janela.`,
    );
    return false;
  }

  const mensagens = await buscarMensagensPendentes(dw);

  let index = 0;

  if (!mensagens || mensagens.length === 0) {
    console.log("Fila vazia.");
    return false;
  }

  let enviosComSucesso = 0;

  for (const msg of mensagens) {
    if (pararSolicitado) {
      console.log("Parada solicitada: nao vou iniciar novos envios de campanha.");
      return true;
    }

    // Voce pode ter aberto o WhatsApp no meio da rodada.
    if (enviosPausados()) {
      console.log("Envios pausados no meio da rodada. O resto da fila espera.");
      return true;
    }
    index++;
    console.log(`[${index}/${mensagens.length}] Preparando envio`);
    try {
      const resultadoRegistrado = await buscarResultadoRegistrado(
        feedbackDb,
        msg.id,
      );

      if (resultadoRegistrado) {
        console.log(
          `Mensagem ${msg.id} ja registrada no bot_feedback como ${resultadoRegistrado.status}; pulando para evitar duplicidade.`,
        );
        continue;
      }

      await processarRespostasPendentes(sock, feedbackDb);

      if (!dentroDaJanelaDeEnvio()) {
        console.log("Campanha pausada porque a janela de envio acabou.");
        return true;
      }

      const numeroNormalizado = normalizarNumero(msg.phone);

      if (!numeroNormalizado) {
        console.log("Numero invalido:", msg.phone);
        await registrarResultado(
          feedbackDb,
          msg.id,
          "failed",
          "invalid_number",
        );
        continue;
      }

      if (await contatoEmOptOut(feedbackDb, numeroNormalizado)) {
        console.log("Contato em opt-out, pulando user_id:", msg.user_id);
        await registrarResultado(feedbackDb, msg.id, "failed", "auto_opt_out");
        continue;
      }

      const bloqueadoAte = await campanhaBloqueadaParaContato(
        feedbackDb,
        numeroNormalizado,
      );

      if (bloqueadoAte) {
        console.log(
          `Contato ${numeroNormalizado} conversou recentemente. Campanha bloqueada ate ${bloqueadoAte}.`,
        );
        continue;
      }

      const totalHistorico = await contarEnviosUltimos7Dias(dw, msg.user_id);
      const totalSessao = contadorSessao[msg.user_id] || 0;

      const total = totalHistorico + totalSessao;

      if (total >= 2 && msg.campaign_id !== "low_user_feedback") {
        console.log("Limite semanal atingido para user_id:", msg.user_id);
        await registrarResultado(
          feedbackDb,
          msg.id,
          "failed",
          "weekly_limit_exceeded",
        );
        continue;
      }

      // Intervalo minimo entre campanhas para a mesma pessoa.
      //
      // De proposito NAO marcamos como falha: a mensagem continua na fila e
      // sai sozinha quando o intervalo vencer. Marcar falha excluiria a
      // pessoa daquela campanha para sempre, porque as views de regra tratam
      // falha como "ja foi tentado" (a unica excecao la e o limite semanal).
      //
      // low_user_feedback fica de fora, como no limite semanal: essas voce
      // revisa uma a uma antes de aprovar.
      if (msg.campaign_id !== "low_user_feedback") {
        const campanhaRecente = await campanhaRecenteParaTelefone(
          dw,
          numeroNormalizado,
        );

        if (campanhaRecente) {
          console.log(
            `${numeroNormalizado} recebeu campanha em ${campanhaRecente}; intervalo minimo de ${HORAS_ENTRE_CAMPANHAS}h nao venceu. Continua na fila.`,
          );
          continue;
        }
      }

      // Ultima linha de defesa contra mandar duas mensagens para o MESMO
      // numero. As travas anteriores olham user_id, e a mesma pessoa pode ter
      // dois cadastros com o mesmo telefone. Aqui olhamos o telefone de
      // verdade, na hora do envio.
      if (telefonesAtendidosNaSessao.has(numeroNormalizado)) {
        console.log(
          `Ja enviei para ${numeroNormalizado} nesta rodada (cadastro duplicado?). Pulando para nao mandar repetido.`,
        );
        await registrarResultado(
          feedbackDb,
          msg.id,
          "failed",
          "telefone_ja_atendido_nesta_rodada",
        );
        continue;
      }

      const jid = await verificarNumeroWhatsApp(sockAtivo(sock), numeroNormalizado);

      if (!jid) {
        console.log("Numero nao encontrado no WhatsApp:", numeroNormalizado);
        await registrarResultado(
          feedbackDb,
          msg.id,
          "failed",
          "not_on_whatsapp",
        );
        continue;
      }

      const podeContinuarAposCooldown = await aplicarCooldownHorarioSeNecessario(
        perfilCadencia,
        enviosUltimaHora,
      );

      if (podeContinuarAposCooldown === false) {
        return true;
      }

      console.log(
        `Enviando mensagem ${msg.id} para ${numeroNormalizado} (${String(msg.message_text || "").length} caracteres)`,
      );

      // Checagens de pausa em TRES momentos: antes de digitar, e de novo
      // logo antes de mandar. A digitacao simulada leva ate 20s, e voce
      // pode abrir o WhatsApp exatamente nesse intervalo.
      let abortadoPorPausa = false;

      await executarComEnvioExclusivo(async () => {
        const atual = sockAtivo(sock);

        if (enviosPausados()) {
          abortadoPorPausa = true;
          return;
        }

        await simularDigitacao(atual, jid, msg.message_text, perfilCadencia);

        if (enviosPausados()) {
          abortadoPorPausa = true;
          return;
        }

        await enviarMensagemComConfirmacao(atual, jid, {
          text: msg.message_text,
        });
      });

      if (abortadoPorPausa) {
        console.log(
          "Envios pausados no ultimo instante: NAO enviei. A mensagem continua na fila.",
        );
        return true;
      }

      await registrarResultado(feedbackDb, msg.id, "sent");
      telefonesAtendidosNaSessao.add(numeroNormalizado);
      enviosComSucesso++;
      registrarEnvioNaCadencia();
      // Atualiza o retrato a cada envio, para os numeros no seu celular
      // acompanharem em tempo real (sem recalcular os candidatos, que e caro).
      await publicarEstadoDaFila(dw, false);
      const restante = totalFila - index;
      console.log(`Restam aproximadamente ${restante} mensagens na fila`);
      const tempoEstimadoSegundos = estimarTempoRestanteSegundos(
        restante,
        enviosComSucesso,
        perfilCadencia,
      );
      console.log(
        `Tempo estimado restante: ~${Math.ceil(tempoEstimadoSegundos / 60)} min`,
      );
      contadorSessao[msg.user_id] = (contadorSessao[msg.user_id] || 0) + 1;

      console.log("Mensagem enviada com sucesso");
      console.log(
        `Texto enviado com sucesso: "${primeirasFrases(msg.message_text)}"`,
      );

      if (index < mensagens.length) {
        const continuar = await pausarEntreEnvios("campanha");
        if (!continuar) return true;
      }
    } catch (erro) {
      console.log("Erro ao enviar:", erro.message);

      if (ehErroDeConexao(erro.message)) {
        // A conexao caiu: a mensagem nao foi recusada, ela nem chegou a sair.
        // Nao registramos falha (isso a tiraria da fila para sempre). Ela
        // continua pendente e sai quando a conexao voltar.
        console.log(
          "Conexao caiu; a mensagem continua pendente e sera tentada de novo.",
        );

        avisarCelular(
          "Conexao do WhatsApp caiu",
          "Pausei os envios. As mensagens continuam na fila e saem quando a conexao voltar.",
          { prioridade: 4, tags: "warning" },
        );

        // Sem conexao nao adianta seguir para as proximas: pararia tudo com
        // o mesmo erro. Encerramos esta rodada e o worker tenta de novo.
        const backoff = calcularBackoffErro();
        await esperarSeAindaDentroDaJanela(backoff, "Aguardando a conexao voltar");
        return true;
      }

      await registrarResultado(feedbackDb, msg.id, "failed", erro.message);

      if (index < mensagens.length) {
        const backoff = calcularBackoffErro();
        const continuar = await esperarSeAindaDentroDaJanela(
          backoff,
          "Backoff apos erro de envio",
        );
        if (!continuar) return true;
      }
    }
  }

  return true;
}

// Espera terminar qualquer envio em andamento (campanha ou resposta
// automatica) antes de fechar os bancos. Sem isso, um envio pode ser aceito
// pelo WhatsApp e falhar ao registrar o resultado, o que faria a mesma
// mensagem ser enviada de novo na proxima subida do bot.
async function aguardarEnviosEmAndamento(timeoutMs = 60000) {
  const limite = Date.now() + timeoutMs;

  while (Date.now() < limite) {
    // Promise.race garante que o timeout seja respeitado mesmo se um envio
    // ficar preso (por exemplo, socket morto dentro do sendMessage).
    const restante = Math.max(0, limite - Date.now());
    await Promise.race([envioExclusivo.catch(() => {}), delay(restante)]);

    if (
      !processandoRespostas &&
      !lendoRespostasAprovadas &&
      mensagensRecebidasEmProcessamento === 0
    ) {
      return true;
    }

    await delay(250);
  }

  console.log(
    "[parada] Aviso: tempo esgotado esperando o trabalho em andamento terminar.",
  );
  return false;
}

async function encerrarBot() {
  if (encerramentoIniciado) return;
  encerramentoIniciado = true;

  console.log("[parada] Iniciando encerramento seguro do bot...");

  // Se o reconcile inicial ainda esta rodando, espera antes de fechar os
  // bancos por baixo dele.
  const limiteStartup = Date.now() + 30000;
  while (startupEmAndamento && Date.now() < limiteStartup) {
    await delay(250);
  }

  // Drenamos com o listener de mensagens AINDA ativo: tudo que chegar agora
  // continua sendo registrado (inclusive pedido de opt-out).
  console.log("[parada] Aguardando trabalho em andamento...");
  const drenouTudo = await aguardarEnviosEmAndamento();

  if (!drenouTudo) {
    console.log(
      "[parada] ATENCAO: encerrando com trabalho ainda em andamento; pode haver registro incompleto.",
    );
  }

  // So agora fechamos o socket. Fechar e melhor do que apenas remover o
  // listener: com o socket fechado o WhatsApp considera o bot offline e
  // guarda as mensagens que chegarem, entregando na proxima conexao. Se
  // deixassemos o socket aberto sem listener, o Baileys continuaria
  // confirmando o recebimento e essas mensagens se perderiam para sempre.
  // Por isso o listener de mensagens continua ativo aqui: o proprio end()
  // interrompe a entrega, sem descartar nada no meio do caminho.
  try {
    activeSock?.ev?.removeAllListeners("connection.update");
    activeSock?.end?.(undefined);
  } catch (erro) {
    console.log("[parada] Aviso ao fechar socket:", erro?.message || erro);
  }

  // Espera curta para o caso de alguma mensagem ter entrado durante o
  // fechamento do socket, para nao fechar o banco por baixo dela.
  await aguardarEnviosEmAndamento(10000);

  const dw = activeDw;
  const feedbackDb = activeFeedbackDb;

  try {
    if (dw && feedbackDb) {
      console.log("[parada] Rodando reconcile final...");
      await reconciliarFeedbackNoDw(dw, feedbackDb);
    }
  } catch (erro) {
    console.log("[parada] Reconcile final falhou:", erro?.message || erro);
  }

  try {
    await fecharConexao(dw);
  } catch (erro) {
    console.log("[parada] Aviso ao fechar DW:", erro.message);
  }

  try {
    await fecharConexao(feedbackDb);
  } catch (erro) {
    console.log("[parada] Aviso ao fechar feedback:", erro.message);
  }

  console.log("[parada] Bot encerrado com seguranca.");
  process.exit(0);
}

async function iniciarWorker(sock, dw, feedbackDb) {
  console.log("Worker continuo iniciado.");
  let dwAtual = dw;
  let feedbackDbAtual = feedbackDb;
  definirConexoesAtivas(dwAtual, feedbackDbAtual);

  // O ciclo principal roda a cada 60s. Suas aprovacoes nao precisam esperar
  // tanto, entao a caixa de respostas e conferida a cada 10s.
  const vigiaRespostas = setInterval(() => {
    if (pararSolicitado) return;

    processarRespostasAprovadas(activeSock || sock, feedbackDbAtual).catch(
      (erro) => console.log(`[troca] erro na caixa de respostas: ${erro?.message || erro}`),
    );
  }, 10000);
  vigiaRespostas.unref();

  while (true) {
    if (pararSolicitado) {
      await encerrarBot();
      return;
    }

    try {
      const sockAtual = activeSock || sock;
      await processarRespostasPendentes(sockAtual, feedbackDbAtual);
      // Respostas que voce aprovou entram por arquivo, nao pelo banco.
      await processarRespostasAprovadas(sockAtual, feedbackDbAtual);
      // Retrato completo a cada volta do ciclo (inclui os candidatos).
      await publicarEstadoDaFila(dwAtual, true);
      console.log("Verificando fila...");
      const houveProcessamento = await processarFila(
        sockAtual,
        dwAtual,
        feedbackDbAtual,
      );

      // Se ja pedimos parada, o encerrarBot faz o reconcile final logo em
      // seguida. Rodar duas vezes so atrasaria o encerramento.
      if (houveProcessamento && !pararSolicitado) {
        try {
          await reconciliarFeedbackNoDw(dwAtual, feedbackDbAtual);
        } catch (erro) {
          console.log("Erro: reconcile falhou apos processamento:", erro.message);
          console.log(
            "Bot sera encerrado para evitar reprocessar a fila e reenviar mensagens ja registradas no feedback.",
          );
          process.exit(1);
        }
      }
    } catch (erro) {
      console.log("Erro no worker continuo:", erro.message);
    }

    if (pararSolicitado) {
      await encerrarBot();
      return;
    }

    await delayInterrompivel(60 * 1000);
  }
}
