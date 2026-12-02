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
  //
  // Desde 25/11/2026 a janela abre as 9h, por causa das boas-vindas ("se for
  // muito tarde, sempre a partir das 9"). As OUTRAS campanhas continuam
  // comecando as 10h: ver CAMPANHAS_A_PARTIR_DAS, mais abaixo.
  sendingWindow: {
    startHour: 9,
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

// Teto diario de campanha. O limite por HORA ja existia (hourlyLimitMessages);
// faltava o do DIA, que o plano pedia junto com o envio automatico. Sem ele,
// uma rodada com muitos candidatos manda tudo de uma vez, e volume concentrado
// e exatamente o padrao que faz o WhatsApp bloquear o numero.
//
// Conta TELEFONES distintos atendidos hoje, nao mensagens, e essa lista
// sobrevive a reinicio (fica no ritmo.json junto com a data).
const TETO_DIARIO_CAMPANHA = Number(process.env.TETO_DIARIO_CAMPANHA || 40);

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

function estimarTempoRestanteSegundos(restante) {
  // Desde 25/11/2026 a campanha anda no intervalo sorteado de 3 a 8 min (ver
  // INTERVALO_CAMPANHA_MINUTOS), e nao mais no delay curto com pausa longa.
  return restante * media(...INTERVALO_CAMPANHA_MINUTOS) * 60;
}

require("dotenv").config();

// ========================
// REGRAS DE ENVIO DE 25/11/2026
// ========================
//
// O WhatsApp derrubou o aparelho conectado em 19/11 (31 envios em 1h30) e em
// 24/11 (10 envios em 20 min, logo depois de 40 em 2h no dia 23). Intervalo
// de 1 a 2 minutos, texto igual para todo mundo e rajada logo depois de
// parear: e o retrato de disparo em massa. O que a Luana decidiu:
//
//   - intervalo SORTEADO de 3 a 8 minutos entre uma campanha e outra, contado
//     a partir do ultimo envio de campanha (sobrevive a reinicio, fica no
//     ritmo.json). Sem limite por hora: o intervalo ja segura o ritmo;
//   - boas-vindas so 2 horas depois do cadastro. Se as 2h caem depois das 19h,
//     sai no dia seguinte a partir das 9h (a janela faz isso sozinha);
//   - teto diario proprio das boas-vindas (40 por enquanto, vai subir). As
//     outras campanhas nao entram nessa conta: elas seguem no
//     TETO_DIARIO_CAMPANHA, como antes;
//   - 10 versoes do texto das boas-vindas (isso mora no SQL do motor).
const CAMPANHA_BOAS_VINDAS = "new-user-welcome";

function numeroDoAmbiente(nome, padrao, minimo = 0) {
  const bruto = Number(process.env[nome]);
  return Number.isFinite(bruto) && bruto >= minimo ? bruto : padrao;
}

const BOAS_VINDAS_HORAS_APOS_CADASTRO = numeroDoAmbiente(
  "BOAS_VINDAS_HORAS_APOS_CADASTRO",
  2,
);
const TETO_DIARIO_BOAS_VINDAS = numeroDoAmbiente("TETO_DIARIO_BOAS_VINDAS", 40, 1);

// Teto de NUMEROS NOVOS por dia, somando todas as campanhas (01/12/2026,
// decisao da Luana: "limitar 20 mensagens para numeros novos por dia. So 20").
// Numero novo = quem nunca escreveu pra gente (nenhuma linha em
// incoming_messages). Em 26/11 o WhatsApp tirou o aparelho depois de 52
// mensagens em 21h, todas para numeros que nunca tinham falado com a gente.
// Quem ja escreveu alguma vez nao conta, e resposta nunca conta.
const TETO_DIARIO_NUMEROS_NOVOS = numeroDoAmbiente("TETO_DIARIO_NUMEROS_NOVOS", 20, 1);
const CAMPANHAS_A_PARTIR_DAS = numeroDoAmbiente("CAMPANHAS_A_PARTIR_DAS", 10);
const INTERVALO_CAMPANHA_MINUTOS = (() => {
  const min = numeroDoAmbiente("INTERVALO_CAMPANHA_MIN_MINUTOS", 3, 1);
  const max = numeroDoAmbiente("INTERVALO_CAMPANHA_MAX_MINUTOS", 8, 1);
  return max >= min ? [min, max] : [min, min];
})();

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

// A cortina existe para o dump de sessao do Baileys nao cair no log em texto
// claro. So que, do jeito anterior, ela era ligada ANTES da decisao: a propria
// linha que a acionou sumia, e junto com ela 1,5 segundo de TUDO - inclusive
// erro nosso, inclusive o motivo de uma queda. O bot.log ficava cego
// justamente nos momentos de problema de sessao.
//
// Agora: a decisao usa o estado ANTERIOR, fica um marcador no lugar do trecho
// omitido (para o buraco ser visivel), e a janela caiu de 1500ms para 300ms,
// o suficiente para o dump em varios pedacos e curto o bastante para nao
// engolir o resto.
function filtrarWriteStream(originalWrite) {
  return function writeFiltrado(chunk, encoding, callback) {
    const texto = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    const agora = Date.now();
    const cortinaJaEstavaAtiva = agora < ocultarStreamBaileysAte;

    if (contemLogSensivelBaileys(texto)) {
      ocultarStreamBaileysAte = agora + 300;

      if (!cortinaJaEstavaAtiva) {
        return originalWrite(
          "[baileys] trecho de sessao omitido do log\n",
          typeof encoding === "function" ? undefined : encoding,
          typeof encoding === "function" ? encoding : callback,
        );
      }
    }

    if (cortinaJaEstavaAtiva) {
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
const filaDeAvisos = require("./avisos");
const { normalizarNumero, completarNonoDigitoBrasil } = require("./telefone");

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

  // A fila em disco grava o aviso ANTES de tentar publicar. Antes daqui era um
  // POST solto: se a rede piscasse naquele segundo, o aviso deixava de existir,
  // sem rastro. Os 14 lugares que chamam esta funcao nao mudaram nada.
  filaDeAvisos
    .avisar(titulo, texto, { ...opcoes, origem: "bot" })
    .catch((erro) => {
      console.log(`[aviso] falha inesperada na fila: ${erro?.message || erro}`);
    });
}
const SERVER_ACK_STATUS = WAMessageStatus?.SERVER_ACK ?? 2;
// Status 0 e recusa do servidor. Antes ninguem olhava para ele: caia no mesmo
// balde do "nao vi ACK a tempo" e a mensagem acabava anotada como enviada.
const ERROR_ACK_STATUS = WAMessageStatus?.ERROR ?? 0;
// 20s, nao 5s. Medido em 20/08/2026: em 115 envios seguidos a confirmacao
// NUNCA chegou dentro de 5 segundos. Este bot se anuncia como aparelho ausente
// de proposito (markOnlineOnConnect: false, para o celular dela continuar
// apitando), e essa e uma das duas hipoteses para a demora. A outra era a
// comparacao exigente demais, corrigida em chaveMensagemIgual.
//
// O custo de esperar mais e baixo: a campanha ja pausa cerca de 60s entre
// envios, entao 20s cabem dentro do intervalo que existe de qualquer jeito.
const SEND_ACK_TIMEOUT_MS = 20000;

// Motivo gravado junto do 'sent' quando o WhatsApp nao confirmou dentro do
// prazo. Continua 'sent' de proposito: reenviar duplicaria a mensagem, e
// duplicidade e pior. O que muda e que deixa de passar por sucesso silencioso.
const MOTIVO_SEM_CONFIRMACAO = "sem_confirmacao_do_whatsapp";

let reconnectAttempts = 0;
let restartingConnection = false;
let workerStarted = false;
let processandoRespostas = false;
// Quando a sincronizacao interna falha, a campanha para (risco de reenviar para
// quem ja recebeu), mas a escuta continua. Ver o catch do reconcile no worker.
// O motivo e a hora vao para o batimento, para o supervisor poder avisar que a
// escuta esta de pe mas de asa quebrada.
let campanhaBloqueadaPorReconcile = false;
let motivoDoModoDegradado = null;
let degradadoDesdeQuando = null;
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

// ========================
// BATIMENTO (sinal de vida)
// ========================
//
// "O processo existe" NAO e a mesma coisa que "a escuta esta viva". Um bot com
// o processo de pe e a conexao do WhatsApp caida parece saudavel para quem so
// olha a lista de processos, e era exatamente esse o cenario que passava batido
// pelo vigia. Aqui a escuta assina um papel a cada 30 segundos dizendo como
// realmente esta; quem vigia le a HORA desse papel.
const ARQUIVO_BATIMENTO =
  process.env.ARQUIVO_BATIMENTO ||
  path.join(PASTA_SUGESTOES, "..", "batimento.json");

const INTERVALO_BATIMENTO_MS = 30 * 1000;

let estadoDaConexao = "iniciando";
let ultimaMensagemRecebidaEm = null;
let temporizadorBatimento = null;

function escreverBatimento() {
  const dados = {
    quando: new Date().toISOString(),
    conexao: estadoDaConexao,
    ultimaMensagemEm: ultimaMensagemRecebidaEm,
    pid: process.pid,
    enviosPausados: enviosPausados(),
    // "Estou de pe, recebendo, mas nao estou enviando campanha." Sem isso, a
    // escuta parar de se matar por falha de reconcile (item 1.7) seria pior do
    // que o problema: campanha parada e ninguem sabendo. Quem le e o supervisor.
    modo: campanhaBloqueadaPorReconcile ? "degradado" : "normal",
    motivo: campanhaBloqueadaPorReconcile ? motivoDoModoDegradado : null,
    desde: campanhaBloqueadaPorReconcile ? degradadoDesdeQuando : null,
  };

  try {
    const temporario = `${ARQUIVO_BATIMENTO}.tmp`;
    fs.writeFileSync(temporario, JSON.stringify(dados), "utf8");
    fs.renameSync(temporario, ARQUIVO_BATIMENTO);
  } catch (erro) {
    // Falhar aqui nao pode derrubar nada: no pior caso o vigia acha que o bot
    // morreu e religa, o que e recuperavel. O contrario (morrer por causa do
    // batimento) nao seria.
    console.log(`[batimento] nao consegui escrever: ${erro?.message || erro}`);
  }
}

function iniciarBatimento() {
  if (temporizadorBatimento) return;

  escreverBatimento();
  temporizadorBatimento = setInterval(escreverBatimento, INTERVALO_BATIMENTO_MS);
  // Nao segurar o processo vivo so por causa do batimento.
  if (temporizadorBatimento.unref) temporizadorBatimento.unref();
}

function pararBatimento() {
  if (!temporizadorBatimento) return;

  clearInterval(temporizadorBatimento);
  temporizadorBatimento = null;

  // Ao sair de proposito, o ultimo batimento diz que foi de proposito. Assim o
  // vigia nao trata uma parada combinada como se fosse queda.
  estadoDaConexao = "encerrado";
  escreverBatimento();
}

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

// ========================
// PENDENCIAS: TODA MENSAGEM ESPERA UMA DECISAO
// ========================
//
// Ate 18/08/2026 so virava sugestao a mensagem que casasse com uma das duas
// regras. Medido sobre as 18 mensagens reais gravadas: 18 de 18 NAO geravam
// nada. Na pratica, a Luana so sabia de uma mensagem se olhasse o celular, e so
// respondia se lembrasse de colar o texto no chat.
//
// Agora toda mensagem de cliente vira uma PENDENCIA em disco. Ela nao contem
// resposta pronta: contem o que e preciso para escrever uma. Quem escreve o
// rascunho sou eu, no chat com ela - e por isso nao ha custo de API nenhum.
//
// O arquivo fica em PASTA_SUGESTOES junto das sugestoes de regra, porque a rota
// /sugestoes do supervisor ja le essa pasta e o banco fica travado pelo bot
// enquanto ele roda (bot.js:538-547): arquivo e o unico jeito de eu conseguir
// ler isso com o sistema no ar.
function caminhoDaPendencia(id) {
  return path.join(PASTA_SUGESTOES, `pendencia-${id}.json`);
}

function registrarPendencia(dados) {
  try {
    garantirPasta(PASTA_SUGESTOES);
    gravarJsonAtomico(caminhoDaPendencia(dados.id), dados);
    return true;
  } catch (erro) {
    console.log(`[pendencia] falha ao gravar: ${erro?.message || erro}`);
    return false;
  }
}

function lerPendencias() {
  try {
    garantirPasta(PASTA_SUGESTOES);
    return fs
      .readdirSync(PASTA_SUGESTOES)
      .filter((n) => n.startsWith("pendencia-") && n.endsWith(".json"))
      .map((n) => {
        try {
          return JSON.parse(fs.readFileSync(path.join(PASTA_SUGESTOES, n), "utf8"));
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

// Fecha as pendencias de um contato. Chamado quando a resposta sai por aqui e
// tambem quando ela responde pelo celular, por fora do sistema: cobrar resposta
// que ja foi dada seria pior do que nao cobrar.
// Esse contato ja passou pelo sistema alguma vez? Serve para decidir se a
// mensagem que ELA manda pelo celular deve ser guardada.
//
// A regra e conservadora de proposito: so guarda conversa de quem ja tem
// pendencia, ou seja, de quem ja escreveu para o numero do negocio. O WhatsApp
// dela e o mesmo da vida pessoal, e gravar tudo que sai dali colocaria conversa
// de familia dentro do banco do projeto. Decidido assim em 31/08/2026.
function contatoConhecidoDoSistema(telefone) {
  const alvo = new Set(variantesDoTelefone(telefone));
  if (!alvo.size) return false;

  for (const p of lerPendencias()) {
    if (variantesDoTelefone(p.telefone).some((v) => alvo.has(v))) return true;
  }

  return false;
}

async function registrarMensagemQueVoceMandou(db, msg, phone, texto) {
  await executarSql(
    db,
    `
      INSERT OR REPLACE INTO outgoing_messages
        (message_key, jid, phone, message_text, sent_at)
      VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    `,
    msg.key.id,
    msg.key.remoteJid,
    phone,
    texto,
  );
}

function fecharPendenciasDoContato(telefone, motivo) {
  if (!telefone) return 0;

  // Compara por VARIANTES do numero, nunca por igualdade de texto. O mesmo
  // telefone chega com e sem o nono digito dependendo de onde veio, e a
  // comparacao exata falhava em silencio: a pendencia continuava aberta
  // cobrando uma resposta que ja tinha sido dada. Aconteceu em 28/08/2026.
  const alvo = new Set(variantesDoTelefone(telefone));
  if (!alvo.size) return 0;

  let fechadas = 0;

  for (const p of lerPendencias()) {
    if (p.status !== "aberta") continue;
    if (!variantesDoTelefone(p.telefone).some((v) => alvo.has(v))) continue;

    p.status = "respondida";
    p.fechadaEm = new Date().toISOString();
    p.fechadaPor = motivo;

    if (registrarPendencia(p)) fechadas++;
  }

  if (fechadas > 0) {
    console.log(`[pendencia] ${fechadas} pendencia(s) de ${telefone} fechada(s) (${motivo})`);
  }

  return fechadas;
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

// ========================
// RITMO QUE SOBREVIVE AO REINICIO
// ========================
//
// O contador de ritmo e a lista de telefones atendidos viviam SO na memoria.
// Depois de um reinicio (e o motor reinicia o bot duas vezes por dia), os dois
// zeravam: o bot podia mandar mais um lote inteiro na mesma hora em que ja
// tinha mandado, dobrando o ritmo que foi desenhado justamente para nao chamar
// atencao do WhatsApp - e podia atender de novo um telefone da mesma rodada,
// porque o log do banco fica alguns minutos atras.
const ARQUIVO_RITMO =
  process.env.ARQUIVO_RITMO || path.join(PASTA_SUGESTOES, "..", "ritmo.json");

// A lista de telefones do dia so era filtrada por data no carregarRitmo(), ou
// seja, na SUBIDA do bot. Como o bot fica ligado 24h, ela nunca virava o dia:
// os telefones de ontem continuavam contando hoje. Sozinho isso ja errava (uma
// pessoa atendida ontem era pulada hoje), e com o teto diario ficaria pior:
// depois de alguns dias sem reinicio o teto travaria a campanha para sempre.
let diaDoRitmo = new Date().toISOString().slice(0, 10);

// Telefones que receberam BOAS-VINDAS hoje. E o que o TETO_DIARIO_BOAS_VINDAS
// conta. Fica separado de telefonesAtendidosNaSessao porque o teto das outras
// campanhas (TETO_DIARIO_CAMPANHA) nao pode ser comido pelas boas-vindas.
const boasVindasDoDia = new Set();

// Telefones que nunca tinham escrito pra gente e receberam campanha hoje. E o
// que o TETO_DIARIO_NUMEROS_NOVOS conta.
const numerosNovosDoDia = new Set();

// Quando saiu a ultima mensagem de CAMPANHA, e quanto foi sorteado para a
// proxima. Fica no ritmo.json: sem isso, um reinicio (o motor reinicia o bot a
// cada rodada) liberaria a proxima mensagem na hora, encostada na anterior.
let ultimoEnvioCampanhaEm = 0;
let intervaloCampanhaSorteadoMs = null;

// O teto so vira aviso no celular na rodada em que ele foi ATINGIDO. Depois
// disso toda rodada do dia esbarra nele, e avisar de novo a cada volta do
// ciclo seria o mesmo enxame de avisos da Hele Doceria em 19/09.
const tetosAvisadosNoDia = new Set();

function contarOutrasCampanhasDoDia() {
  let total = 0;
  for (const telefone of telefonesAtendidosNaSessao) {
    if (!boasVindasDoDia.has(telefone)) total++;
  }
  return total;
}

function garantirDiaAtualDoRitmo() {
  const hoje = new Date().toISOString().slice(0, 10);
  if (hoje === diaDoRitmo) return;

  console.log(
    `[ritmo] virou o dia (${diaDoRitmo} para ${hoje}): zerando a lista de telefones do dia.`,
  );

  diaDoRitmo = hoje;
  telefonesAtendidosNaSessao.clear();
  boasVindasDoDia.clear();
  numerosNovosDoDia.clear();
  tetosAvisadosNoDia.clear();
  salvarRitmo();
}

function salvarRitmo() {
  try {
    const dados = {
      dia: new Date().toISOString().slice(0, 10),
      envios: enviosUltimaHoraSessao,
      telefonesDoDia: Array.from(telefonesAtendidosNaSessao),
      boasVindasDoDia: Array.from(boasVindasDoDia),
      numerosNovosDoDia: Array.from(numerosNovosDoDia),
      ultimoEnvioCampanhaEm,
      intervaloCampanhaSorteadoMs,
    };

    const temporario = `${ARQUIVO_RITMO}.tmp`;
    fs.writeFileSync(temporario, JSON.stringify(dados), "utf8");
    fs.renameSync(temporario, ARQUIVO_RITMO);
  } catch (erro) {
    console.log(`[ritmo] nao consegui salvar: ${erro?.message || erro}`);
  }
}

function carregarRitmo() {
  let dados;

  try {
    if (!fs.existsSync(ARQUIVO_RITMO)) return;
    dados = JSON.parse(fs.readFileSync(ARQUIVO_RITMO, "utf8"));
  } catch (erro) {
    console.log(`[ritmo] arquivo ilegivel, comecando limpo: ${erro?.message || erro}`);
    return;
  }

  const hoje = new Date().toISOString().slice(0, 10);
  const umaHoraAtras = Date.now() - 60 * 60 * 1000;

  // Envios: so os da ultima hora importam para o ritmo.
  const recentes = (dados.envios || []).filter(
    (quando) => Number(quando) > umaHoraAtras,
  );
  enviosUltimaHoraSessao.push(...recentes);

  // Telefones: a lista e do DIA. De outro dia, nao vale (o limite por pessoa de
  // periodo mais longo e conferido no banco, nao aqui).
  if (dados.dia === hoje) {
    for (const telefone of dados.telefonesDoDia || []) {
      telefonesAtendidosNaSessao.add(telefone);
    }

    for (const telefone of dados.boasVindasDoDia || []) {
      boasVindasDoDia.add(telefone);
    }

    for (const telefone of dados.numerosNovosDoDia || []) {
      numerosNovosDoDia.add(telefone);
    }
  }

  // O intervalo vale atravessando o dia e o reinicio: o que importa e o tempo
  // desde a ultima mensagem, nao a data.
  const ultimo = Number(dados.ultimoEnvioCampanhaEm);
  if (Number.isFinite(ultimo) && ultimo > 0 && ultimo <= Date.now()) {
    ultimoEnvioCampanhaEm = ultimo;
    const sorteado = Number(dados.intervaloCampanhaSorteadoMs);
    intervaloCampanhaSorteadoMs =
      Number.isFinite(sorteado) && sorteado > 0 ? sorteado : null;
  }

  diaDoRitmo = hoje;

  console.log(
    `[ritmo] retomando: ${recentes.length} envio(s) na ultima hora, ` +
      `${telefonesAtendidosNaSessao.size} telefone(s) ja atendidos hoje ` +
      `(${boasVindasDoDia.size} de ${TETO_DIARIO_BOAS_VINDAS} boas-vindas; ` +
      `${numerosNovosDoDia.size} de ${TETO_DIARIO_NUMEROS_NOVOS} numeros novos).`,
  );
}

// Numero novo = nunca escreveu pra gente. Compara os 8 ultimos digitos porque
// o mesmo telefone aparece com e sem o nono digito e com e sem o 55. Se a
// consulta falhar, trata como NOVO: na duvida, conta no teto.
async function jaEscreveuPraGente(feedbackDb, telefone) {
  const final = String(telefone || "").replace(/\D/g, "").slice(-8);
  if (final.length < 8) return false;

  try {
    const linhas = await consultarSql(
      feedbackDb,
      `SELECT 1 FROM incoming_messages
       WHERE right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 8) = ?
       LIMIT 1`,
      final,
    );
    return linhas.length > 0;
  } catch (erro) {
    console.log(
      `[teto] nao consegui ver se ${telefone} ja escreveu; contando como numero novo: ${erro?.message || erro}`,
    );
    return false;
  }
}

function registrarEnvioNaCadencia() {
  enviosUltimaHoraSessao.push(Date.now());
  enviosDesdePausaLonga++;
  salvarRitmo();
}

function sortearIntervaloCampanhaMs() {
  const [min, max] = INTERVALO_CAMPANHA_MINUTOS;
  return Math.round(randomFloat(min, max) * 60 * 1000);
}

// Segura a proxima mensagem de campanha ate completar o intervalo sorteado
// desde a ultima. Retorna false se a janela fechou ou pediram parada no meio.
async function esperarIntervaloEntreCampanhas() {
  if (!ultimoEnvioCampanhaEm) return true;

  if (!intervaloCampanhaSorteadoMs) {
    intervaloCampanhaSorteadoMs = sortearIntervaloCampanhaMs();
    salvarRitmo();
  }

  const falta = ultimoEnvioCampanhaEm + intervaloCampanhaSorteadoMs - Date.now();
  if (falta <= 0) return true;

  console.log(
    `Intervalo sorteado entre campanhas: ${formatDuration(intervaloCampanhaSorteadoMs)} desde a ultima.`,
  );
  return esperarSeAindaDentroDaJanela(falta, "Esperando o intervalo entre campanhas");
}

function registrarEnvioDeCampanha(msg, telefone) {
  ultimoEnvioCampanhaEm = Date.now();
  intervaloCampanhaSorteadoMs = sortearIntervaloCampanhaMs();

  if (msg.campaign_id === CAMPANHA_BOAS_VINDAS) {
    boasVindasDoDia.add(telefone);
  }

  salvarRitmo();
}

// Boas-vindas so 2h depois do cadastro. Devolve o horario em que libera, ou
// null se ja pode sair. Sem data de cadastro (conta apagada, por exemplo) nao
// segura: e o mesmo comportamento de antes desta regra.
function boasVindasLiberaEm(msg) {
  if (msg.campaign_id !== CAMPANHA_BOAS_VINDAS) return null;

  const cadastro = Date.parse(String(msg.cadastro_em || ""));
  if (!Number.isFinite(cadastro)) return null;

  const libera = cadastro + BOAS_VINDAS_HORAS_APOS_CADASTRO * 60 * 60 * 1000;
  return Date.now() < libera ? new Date(libera) : null;
}

// Pausa que vale para qualquer envio: normal na maioria das vezes, longa a
// cada punhado de mensagens. Retorna false se a janela fechou no meio.
// Desde 25/11/2026 so as RESPOSTAS usam esta pausa; a campanha usa
// esperarIntervaloEntreCampanhas.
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

// Reagir a uma mensagem com emoji, em vez de responder com texto.
//
// Existe porque nem toda mensagem pede resposta. Um "Ok" ou um "obrigada"
// respondido com texto continua uma conversa que ja acabou, e deixado em aberto
// fica cobrando decisao dela de 30 em 30 minutos ate as 21h.
//
// **O emoji vem no pedido, sempre.** Nao existe emoji padrao aqui de proposito:
// quem escolhe e ela, uma vez a cada mensagem.
async function reagirAMensagem(sock, feedbackDb, pedido, arquivo, caminho) {
  const telefone = normalizarNumero(pedido?.telefone || pedido?.phone);
  const emoji = String(pedido?.emoji || "").trim();
  const mensagemId = String(pedido?.mensagemId || "").trim();
  const jid = String(pedido?.jid || "").trim();

  const invalido = (motivo) => {
    console.log(`[reacao] ${arquivo}: ${motivo}`);
    try {
      fs.renameSync(caminho, `${caminho}.invalido`);
    } catch {}
    avisarCelular("Nao consegui reagir", `${motivo} Nada foi enviado.`, {
      prioridade: 4,
      tags: "warning",
    });
  };

  if (!telefone) return invalido("O numero estava invalido.");
  if (!jid) return invalido("Faltou o endereco da conversa.");
  // Sem o id da mensagem original nao ha no que reagir. Mensagens recebidas
  // antes de 22/08/2026 nao tem esse id guardado na pendencia.
  if (!mensagemId) return invalido("Faltou o id da mensagem original.");

  if (await contatoEmOptOut(feedbackDb, telefone)) {
    console.log(`[reacao] ${telefone} esta em opt-out; nada foi enviado.`);
    try {
      fs.renameSync(caminho, `${caminho}.optout`);
    } catch {}
    avisarCelular(
      "Nao reagi a essa mensagem",
      `${telefone} pediu para parar de receber mensagens.`,
      { prioridade: 4, tags: "no_entry" },
    );
    return;
  }

  // Reacao tambem e coisa que chega no celular da pessoa: vale a mesma pausa e
  // a mesma janela de envio do resto. O arquivo NAO e apagado, entao o pedido
  // sai sozinho quando a janela abrir ou quando voce sair do WhatsApp.
  if (enviosPausados()) {
    console.log(`[reacao] envios pausados; ${arquivo} espera voce sair do WhatsApp.`);
    return;
  }

  if (!dentroDaJanelaDeEnvio()) {
    console.log(`[reacao] fora da janela de envio; ${arquivo} espera a proxima.`);
    return;
  }

  try {
    await executarComEnvioExclusivo(async () => {
      await sockAtivo(sock).sendMessage(jid, {
        react: {
          text: emoji,
          key: { remoteJid: jid, id: mensagemId, fromMe: false },
        },
      });
    });
  } catch (erro) {
    // Falha aqui costuma ser conexao. O arquivo fica onde esta e tentamos de
    // novo no proximo ciclo, em vez de perder o pedido dela.
    console.log(`[reacao] falhou para ${telefone}: ${erro?.message || erro}`);
    return;
  }

  try {
    fs.unlinkSync(caminho);
  } catch {}

  registrarEnvioNaCadencia();
  fecharPendenciasDoContato(telefone, `reagi com ${emoji}`);
  console.log(`[reacao] reagi com ${emoji} para ${telefone}`);

  avisarCelular(
    `Reagi com ${emoji}`,
    `Na mensagem de ${telefone}. Foi so a reacao, nenhum texto foi enviado.`,
    { tags: "white_check_mark" },
  );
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

      // Pedido de REAGIR, nao de responder. Sai por um caminho proprio porque
      // nao tem texto, nao entra na fila de respostas e nao simula digitacao.
      if (String(pedido?.emoji || "").trim()) {
        await reagirAMensagem(sock, feedbackDb, pedido, arquivo, caminho);
        continue;
      }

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

      // Quem tem numero no formato antigo (sem o nono digito) escreve de um
      // endereco diferente do telefone: o contato 5551900000000 aparece como
      // 555100000000@s.whatsapp.net. Colar "@s.whatsapp.net" no telefone
      // monta um endereco que NAO existe, e o Baileys aceita sem reclamar:
      // a mensagem some em silencio e voce ainda recebe aviso de sucesso.
      // Aconteceu em 11/08/2026, tres respostas sumiram assim.
      let jid = pedido?.jid;

      if (!jid) {
        try {
          jid = await verificarNumeroWhatsApp(sock, telefone);
        } catch (erro) {
          // Falha de consulta e passageira (conexao instavel). O arquivo fica
          // onde esta e tentamos de novo no proximo ciclo: atrasar a resposta
          // e melhor do que manda-la para um endereco chutado.
          console.log(
            `[troca] nao consegui descobrir o endereco de ${telefone} agora: ${erro?.message || erro}`,
          );
          continue;
        }

        if (!jid) {
          console.log(`[troca] ${telefone} nao tem WhatsApp; resposta nao enviada.`);
          try {
            fs.renameSync(caminho, `${caminho}.sem-whatsapp`);
          } catch {}
          avisarCelular(
            "Resposta nao enviada",
            `${telefone} nao tem WhatsApp ativo. Nada foi enviado.`,
            { prioridade: 4, tags: "warning" },
          );
          continue;
        }
      }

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

// Erro nosso (banco travado, disco, arquivo em uso) nao e culpa de quem ia
// receber. Marcar 'failed' nesse caso tirava a pessoa da campanha PARA SEMPRE,
// porque as views de regra tratam qualquer 'failed' que nao seja
// weekly_limit_exceeded como tentativa final. Um soluco do DuckDB queimava a
// campanha de alguem que nunca chegou a ver mensagem nenhuma.
function ehErroDoSistema(mensagem) {
  const texto = String(mensagem || "").toLowerCase();

  return (
    texto.includes("duckdb") ||
    texto.includes("database") ||
    texto.includes("io error") ||
    texto.includes("could not set lock") ||
    texto.includes("lock on file") ||
    texto.includes("out of memory") ||
    texto.includes("enospc") ||
    texto.includes("eacces") ||
    texto.includes("eperm") ||
    texto.includes("ebusy") ||
    texto.includes("emfile") ||
    // Erro de SQL e bug nosso, nunca culpa de quem ia receber. Sem estes, uma
    // consulta escrita errada marcaria 'failed' em TODA a fila e tiraria essas
    // pessoas da campanha para sempre, por causa de um erro de digitacao.
    texto.includes("binder error") ||
    texto.includes("catalog error") ||
    texto.includes("parser error") ||
    texto.includes("conversion error") ||
    texto.includes("invalid input error")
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

// Antes isto casava por PEDACO de palavra, e o estrago era real: a palavra
// "conta" casava dentro de "contato", "tira" dentro de "tirando". Foi assim que
// "quero excluir meu cadastro" (pedido para apagar a conta no app) disparava
// sozinho a pergunta de descadastro do WhatsApp.
// Agora casa por palavra inteira, e continua funcionando para expressoes de
// mais de uma palavra ("nao consegui"), porque a comparacao e feita com o
// texto cercado de espacos.
function hasAny(text, words) {
  const alvo = ` ${normalizeText(text)} `;
  return words.some((word) => {
    const termo = normalizeText(word);
    return termo ? alvo.includes(` ${termo} `) : false;
  });
}

function scoreByGroups(text, groups) {
  return groups.reduce((score, words) => score + (hasAny(text, words) ? 1 : 0), 0);
}

function regraOptOutReconhecida(text) {
  const limpo = normalizeText(text);

  // Mensagem curta e inequivoca: "PARE", "chega", "me descadastra". Elas nao
  // casavam em nenhum par de grupos, entao a pessoa pedia para sair, nao
  // recebia resposta nenhuma, e no dia seguinte voltava a receber campanha.
  // So vale para mensagem CURTA: "pare de mandar audio pra minha cliente" nao
  // pode virar descadastro.
  if (optOutRule.soloPatterns?.length) {
    const palavras = limpo.split(" ").filter(Boolean);
    if (palavras.length <= 3 && hasAny(limpo, optOutRule.soloPatterns)) {
      return true;
    }
  }

  return optOutRule.intentPatterns.some((pattern) =>
    pattern.allGroups.every((words) => hasAny(limpo, words)),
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

// A comparacao era de igualdade exata da frase inteira: quem respondia
// "sim, quero parar" em vez de "sim" nao era descadastrado, nao recebia
// resposta nenhuma, e continuava recebendo campanha depois de ter pedido para
// sair. Agora vale o COMECO da frase.
//
// A negativa e conferida primeiro de proposito: "nao quero" comeca com "nao",
// e ler isso como confirmacao descadastraria quem disse o contrario.
function comecaCom(texto, palavras) {
  const limpo = normalizeText(texto);
  if (!limpo) return false;

  return palavras.some((palavra) => {
    const termo = normalizeText(palavra);
    if (!termo) return false;
    return limpo === termo || limpo.startsWith(`${termo} `);
  });
}

function isOptOutCancellation(text) {
  return comecaCom(text, optOutRule.cancellationWords);
}

function isOptOutConfirmation(text) {
  if (isOptOutCancellation(text)) return false;
  return comecaCom(text, optOutRule.confirmationWords);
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
      CREATE TABLE IF NOT EXISTS outgoing_messages (
        message_key VARCHAR PRIMARY KEY,
        jid VARCHAR,
        phone VARCHAR,
        message_text VARCHAR,
        sent_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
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
      SELECT
        q.id, q.campaign_id, q.user_id, q.phone, q.message_text,
        -- Data do cadastro, para segurar as boas-vindas ate 2h depois.
        -- Subconsulta (e nao JOIN) para nunca duplicar linha da fila.
        (
          SELECT max(p.created_at)
          FROM silver.profiles AS p
          WHERE p.id = q.user_id
        ) AS cadastro_em
      FROM gold.whatsapp_message_queue AS q
      WHERE q.status = 'pending'
      ORDER BY q.priority ASC, q.created_at ASC, q.id ASC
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
// completarNonoDigitoBrasil mora em telefone.js (mesma regra no bot e no supervisor).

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
  // "5583900000000:12@s.whatsapp.net", e sem isso o "12" virava parte do
  // telefone, gerando um numero que nao existe.
  const digits = String(jid || "")
    .split("@")[0]
    .split(":")[0]
    .replace(/\D/g, "");

  if (!digits) return null;

  return completarNonoDigitoBrasil(digits);
}

// Uma mensagem pode vir embrulhada em varias camadas (efemera dentro de
// visualizacao unica, por exemplo). Desembrulhar UM nivel so, como antes,
// perdia legenda de documento e de foto de visualizacao unica: a cliente
// escreveu texto de verdade, viu a mensagem sair, e para nos nada aconteceu.
function desembrulharMensagem(message) {
  let atual = message;

  for (let i = 0; i < 5 && atual; i++) {
    const dentro =
      atual.ephemeralMessage?.message ||
      atual.viewOnceMessage?.message ||
      atual.viewOnceMessageV2?.message ||
      atual.viewOnceMessageV2Extension?.message ||
      atual.documentWithCaptionMessage?.message ||
      atual.editedMessage?.message;

    if (!dentro) break;
    atual = dentro;
  }

  return atual || {};
}

function extrairTextoMensagem(msg) {
  const message = msg?.message;
  if (!message) return "";

  const conteudo = desembrulharMensagem(message);
  return (
    conteudo.conversation ||
    conteudo.extendedTextMessage?.text ||
    conteudo.imageMessage?.caption ||
    conteudo.videoMessage?.caption ||
    conteudo.documentMessage?.caption ||
    ""
  ).trim();
}

// Quando nao ha texto nenhum, a mensagem NAO pode ser descartada: o WhatsApp ja
// confirmou o recebimento dela antes de nos entregar, entao nunca reenvia. Se
// jogarmos fora, a mensagem deixou de existir para sempre.
// Aqui descobrimos QUE TIPO de mensagem e, para registrar e avisar com uma
// etiqueta honesta em vez de fingir que nao chegou nada.
const TIPOS_DE_MIDIA = [
  ["audioMessage", (c) => (c.audioMessage?.ptt ? "[audio]" : "[audio/musica]")],
  ["imageMessage", () => "[foto sem legenda]"],
  ["videoMessage", () => "[video sem legenda]"],
  ["documentMessage", (c) => `[arquivo: ${c.documentMessage?.fileName || "sem nome"}]`],
  ["stickerMessage", () => "[figurinha]"],
  ["locationMessage", () => "[localizacao]"],
  ["liveLocationMessage", () => "[localizacao ao vivo]"],
  ["contactMessage", () => "[contato]"],
  ["contactsArrayMessage", () => "[contatos]"],
  ["pollCreationMessage", () => "[enquete]"],
  ["pollCreationMessageV3", () => "[enquete]"],
  ["reactionMessage", (c) => `[reagiu com ${c.reactionMessage?.text || "emoji"}]`],
  ["ptvMessage", () => "[video redondo]"],
];

// Ruido tecnico de verdade: nao e mensagem de gente, nao vale avisar. Ainda
// assim vai para o log nomeado, para que nenhum descarte volte a ser mudo.
const TIPOS_TECNICOS = [
  "senderKeyDistributionMessage",
  "protocolMessage",
  "messageContextInfo",
  "keepInChatMessage",
];

// Etiqueta da mensagem que chegou sem conteudo nenhum alcancavel. Virou
// constante em 21/09/2026 porque agora ela decide comportamento, e nao so
// texto: uma entrega assim NAO cancela a proxima entrega do mesmo id.
const MARCA_ILEGIVEL = "[nao consegui ler esta mensagem]";

function descreverMensagemSemTexto(msg) {
  const conteudo = desembrulharMensagem(msg?.message);

  for (const [chave, etiqueta] of TIPOS_DE_MIDIA) {
    if (conteudo[chave]) return { etiqueta: etiqueta(conteudo), tecnico: false };
  }

  const chaves = Object.keys(conteudo || {});
  const soTecnico = chaves.length > 0 && chaves.every((c) => TIPOS_TECNICOS.includes(c));

  if (soTecnico) return { etiqueta: `[${chaves[0]}]`, tecnico: true };

  // Sem conteudo alcancavel: quase sempre mensagem que nao decifrou. E o caso
  // mais importante de avisar, porque a pessoa acha que falou com a gente.
  if (!chaves.length) return { etiqueta: MARCA_ILEGIVEL, tecnico: false };

  return { etiqueta: `[${chaves[0]}]`, tecnico: false };
}

// Memoria curta dos ids ja tratados nesta subida. O banco cobre o caso entre
// reinicios; este Set evita ir ao disco no caminho quente da mensagem.
const idsDeMensagemJaVistos = new Set();
// Ids cuja UNICA entrega ate agora veio ilegivel. Ficam de fora do "ja vista"
// para que o reenvio decifrado passe. Ver comoFoiVista.
const idsVistosIlegiveis = new Set();
const LIMITE_IDS_EM_MEMORIA = 500;

function marcarComoVista(messageKey, ilegivel = false) {
  if (!messageKey) return;

  idsDeMensagemJaVistos.add(messageKey);

  if (ilegivel) idsVistosIlegiveis.add(messageKey);
  else idsVistosIlegiveis.delete(messageKey);

  if (idsDeMensagemJaVistos.size > LIMITE_IDS_EM_MEMORIA) {
    // Set em JS preserva ordem de insercao: o primeiro e o mais antigo.
    const maisAntigo = idsDeMensagemJaVistos.values().next().value;
    idsDeMensagemJaVistos.delete(maisAntigo);
    idsVistosIlegiveis.delete(maisAntigo);
  }
}

// Devolve "nao", "ilegivel" ou "sim".
//
// A diferenca entre "ilegivel" e "sim" existe desde 21/09/2026, e ela conserta
// uma mensagem de cliente que se perdeu de verdade.
//
// O WhatsApp entrega a mesma mensagem duas vezes quando a primeira nao decifra:
// vem um envelope vazio e, segundos depois, o mesmo id com o conteudo. Antes o
// bot marcava o id como visto ANTES de tentar ler, entao a entrega vazia
// envenenava o id e o reenvio bom caia no "ja vista antes". Aconteceu com a
// Valeria em 20/09/2026: o painel ficou com "[nao consegui ler esta mensagem]"
// e o texto que ela escreveu nunca chegou em ninguem.
//
// Agora entrega vazia nao cancela a proxima do mesmo id. Vazia atras de vazia
// continua sendo ignorada, entao isso nao vira enxurrada.
async function comoFoiVista(db, messageKey) {
  if (!messageKey) return "nao";

  if (idsDeMensagemJaVistos.has(messageKey)) {
    return idsVistosIlegiveis.has(messageKey) ? "ilegivel" : "sim";
  }

  try {
    const linhas = await consultarSql(
      db,
      "SELECT message_text FROM incoming_messages WHERE message_key = ? LIMIT 1",
      messageKey,
    );

    if (!linhas.length) return "nao";

    return linhas[0]?.message_text === MARCA_ILEGIVEL ? "ilegivel" : "sim";
  } catch (erro) {
    // Falha de leitura nao pode virar descarte: no pior caso a Luana recebe um
    // aviso repetido, o que e MUITO melhor do que perder uma mensagem.
    console.log(`[recebida] nao consegui conferir se ja vi ${messageKey}: ${erro?.message || erro}`);
    return "nao";
  }
}

// A regra inteira da repeticao, num lugar so, para poder ser testada sozinha.
//
//   visto="sim"                  ja vimos com conteudo. Repeticao, ignora.
//   visto="ilegivel" + ilegivel  vazia atras de vazia. Repeticao, ignora.
//   visto="ilegivel" + legivel   E O REENVIO BOM. Passa: e ele que salva a
//                                mensagem que antes se perdia.
//   visto="nao"                  primeira vez. Passa.
function devoIgnorarPorRepeticao(visto, ilegivel) {
  if (visto === "sim") return true;
  if (visto === "ilegivel" && ilegivel) return true;
  return false;
}

// Fecha a pendencia que ficou com a etiqueta de ilegivel quando o mesmo id
// chega de novo, agora com conteudo. Sem isso o painel mostraria duas linhas da
// mesma mensagem, uma delas impossivel de responder.
function substituirPendenciaIlegivel(mensagemId) {
  if (!mensagemId) return 0;

  let trocadas = 0;

  for (const p of lerPendencias()) {
    if (p.status !== "aberta") continue;
    if (p.mensagemId !== mensagemId) continue;
    if (p.recebido !== MARCA_ILEGIVEL) continue;

    p.status = "substituida";
    p.fechadaEm = new Date().toISOString();
    p.fechadaPor = "a mensagem chegou de novo, agora legivel";

    if (registrarPendencia(p)) trocadas++;
  }

  if (trocadas > 0) {
    console.log(`[pendencia] ${trocadas} pendencia(s) ilegivel(is) substituida(s) pelo texto de verdade`);
  }

  return trocadas;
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

// Quem esta esperando resposta sua nao pode receber campanha por cima. Isso e
// diferente do bloqueio por conversa recente (campaign_blocked_until, que vale
// ate o dia seguinte): aqui o bloqueio dura ENQUANTO a pendencia estiver aberta,
// mesmo que demore dias.
//
// A pendencia mora em arquivo, nao no banco, porque com o bot ligado o banco
// fica travado e o supervisor nao conseguiria escrever nele.
function contatoComPendenciaAberta(phone) {
  const variantes = new Set(variantesDoTelefone(phone));
  if (!variantes.size) return false;

  let arquivos;

  try {
    if (!fs.existsSync(PASTA_SUGESTOES)) return false;
    arquivos = fs.readdirSync(PASTA_SUGESTOES);
  } catch (erro) {
    // Nao conseguir ler a pasta nao pode virar "entao pode mandar". Na duvida,
    // segura: campanha adiada custa um dia, campanha por cima de quem esta
    // esperando resposta custa a confianca da pessoa.
    console.log(
      `[pendencia] nao consegui ler ${PASTA_SUGESTOES} (${erro?.message || erro}); adiando a campanha por seguranca.`,
    );
    return true;
  }

  for (const nome of arquivos) {
    if (!nome.startsWith("pendencia-") || !nome.endsWith(".json")) continue;

    try {
      const dados = JSON.parse(
        fs.readFileSync(path.join(PASTA_SUGESTOES, nome), "utf8"),
      );

      if (dados?.status !== "aberta") continue;

      for (const variante of variantesDoTelefone(dados.telefone)) {
        if (variantes.has(variante)) return true;
      }
    } catch {
      // Arquivo pela metade (o supervisor pode estar escrevendo agora):
      // ignora este e segue, os outros ainda valem.
    }
  }

  return false;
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

// Entre mandar a mensagem e anotar que mandou existe uma janela. Se o processo
// morresse ali (queda de energia, logoff, kill), a resposta continuava
// 'pending' e saia DE NOVO na proxima subida: a cliente recebia duas vezes.
// Marcar 'sending' antes de mandar fecha essa porta - no boot, o que ficou
// nesse estado nao e reenviado, vira conferencia.
async function marcarRespostaEnviando(db, id) {
  await executarSql(
    db,
    "UPDATE auto_reply_queue SET status = 'sending' WHERE id = ?",
    id,
  );
}

// Na subida: nada que ficou no meio do caminho e reenviado sozinho. A Luana
// decide, com o texto na frente, se aquilo saiu ou nao.
async function conferirRespostasInterrompidas(db) {
  let presas = [];

  try {
    presas = await consultarSql(
      db,
      "SELECT id, phone, message_text FROM auto_reply_queue WHERE status = 'sending'",
    );
  } catch (erro) {
    console.log(`[boot] nao consegui conferir respostas interrompidas: ${erro?.message || erro}`);
    return;
  }

  if (!presas.length) return;

  await executarSql(
    db,
    "UPDATE auto_reply_queue SET status = 'needs_check' WHERE status = 'sending'",
  );

  const lista = presas
    .map((r) => `- ${r.phone}: ${encurtar(r.message_text, 60)}`)
    .join("\n");

  console.log(`[boot] ${presas.length} resposta(s) ficaram no meio do envio; nao vou reenviar.`);

  avisarCelular(
    `${presas.length} resposta(s) ficaram no meio do caminho`,
    `O bot caiu bem na hora de enviar. NAO reenviei nada, para ninguem receber duas vezes.\n\n${lista}\n\nMe chama no chat que a gente confere se saiu.`,
    { prioridade: 4, tags: "warning" },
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

// Casa a confirmacao com o envio SO pelo id da mensagem.
//
// Antes conferia tambem o endereco e o fromMe. O id e gerado por nos
// (generateMessageIDV2) e e unico, entao exigir o resto nao acrescentava
// seguranca nenhuma e tirava muita: neste sistema o endereco volta em outra
// forma (sem o nono digito, ou como "@lid"), e a confirmacao nunca casava.
//
// O estrago era invisivel: 115 envios seguidos sem uma unica confirmacao, todos
// anotados como sucesso, ate 20/08/2026.
function chaveMensagemIgual(a, b) {
  return Boolean(a?.id && b?.id && a.id === b.id);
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
        const statusRecebido = item.update?.status;

        if (!chaveMensagemIgual(item.key, key)) {
          // Deixa rastro do que NAO casou. Ate 20/08/2026 nao havia como saber
          // por que a confirmacao nunca chegava, justamente porque o que nao
          // casava sumia sem deixar nada no log.
          console.log(
            `[ack] chegou update que nao e o meu: id=${item.key?.id} jid=${item.key?.remoteJid} fromMe=${item.key?.fromMe} status=${statusRecebido} (eu espero id=${key.id})`,
          );
          continue;
        }

        const status = statusRecebido;
        console.log(`ACK da mensagem ${key.id}: status ${status}`);

        // Recusa explicita do servidor. Nao e demora, e "nao aceitei": tem
        // que virar falha, nunca envio.
        if (status === ERROR_ACK_STATUS) {
          cleanup();
          reject(new Error("send_recusado_pelo_servidor"));
          return;
        }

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
    return { confirmado: true, status: statusInicial, motivo: null };
  }

  try {
    const status = await monitorAck.promise;
    return { confirmado: true, status, motivo: null };
  } catch (erro) {
    // Recusa do servidor sobe como erro de verdade: a mensagem NAO saiu, e
    // chamar isso de "enviada" era justamente a mentira da Etapa 3.
    if (String(erro?.message || "").includes("recusado_pelo_servidor")) {
      throw erro;
    }

    // Aqui e o caso honesto do "nao sei": o WhatsApp aceitou no socket mas
    // ninguem confirmou a tempo. Nao reenvio (duplicaria), mas tambem nao
    // conto como sucesso.
    console.log(
      `Aviso: ACK nao observado para ${key.id} em ${formatDuration(SEND_ACK_TIMEOUT_MS)} (${erro.message}). NAO vou reenviar, mas isto nao conta como confirmado.`,
    );
    return { confirmado: false, status: statusInicial, motivo: erro.message };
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
      confirmado: true,
      motivoNaoConfirmado: null,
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
    const ack = await observarAckMensagem(mensagemEnviada, monitorAck);

    return {
      key: mensagemEnviada?.key,
      status: ack.status,
      confirmado: ack.confirmado,
      motivoNaoConfirmado: ack.motivo,
    };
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
          let resultadoEnvioResposta = null;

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

            // Ultimo passo antes de sair de verdade: a partir daqui, se o
            // processo morrer, ninguem reenvia sozinho.
            await marcarRespostaEnviando(feedbackDb, resposta.id);

            resultadoEnvioResposta = await enviarMensagemComConfirmacao(
              atual,
              resposta.jid,
              { text: resposta.message_text },
            );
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
          fecharPendenciasDoContato(resposta.phone, "respondida por aqui");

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

          // Se o WhatsApp nao confirmou o recebimento, isso precisa aparecer.
          // Dizer so "enviei" para algo que ninguem confirmou e a mesma mentira
          // que a Etapa 3 esta consertando do lado da campanha.
          if (resultadoEnvioResposta?.confirmado === false) {
            console.log(
              `Resposta ${resposta.id} saiu SEM confirmacao do WhatsApp (${resultadoEnvioResposta?.motivoNaoConfirmado || "motivo nao informado"}).`,
            );

            avisarCelular(
              "A resposta saiu, mas o WhatsApp nao confirmou",
              `Para ${resposta.phone}. Nao reenviei, para nao chegar duas vezes, mas nao da para garantir que chegou. Vale conferir no aparelho.`,
              { prioridade: 4, tags: "warning" },
            );
          }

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

// Reenvio quando quem responde e o atendimento automatico da conta comercial.
//
// Decisao da Luana em 30/10/2026: na boas-vindas e no cupom, se a resposta for
// a mensagem automatica do WhatsApp Business ("agradece seu contato, como
// podemos ajudar?"), a nossa mensagem fica enterrada embaixo do menu dela.
// Entao mandamos de novo, LOGO DEPOIS, UMA vez so, sem pedir aval. Se vier
// outra automatica depois do reenvio, segue o fluxo normal (vira pendencia).
//
// A memoria e so da sessao, de proposito: o reenvio vale para a automatica que
// chega em minutos. Um reinicio no meio apaga a lembranca e a mensagem segue o
// fluxo normal, que e o lado seguro (nao reenvia).
const ultimaCampanhaPorTelefone = new Map();
const JANELA_RESPOSTA_AUTOMATICA_MS = 10 * 60 * 1000;

function campanhaComReenvio(campanhaId) {
  const id = String(campanhaId || "");
  return id === "new-user-welcome" || id.startsWith("cupom");
}

function lembrarCampanhaEnviada(telefone, msg) {
  if (!campanhaComReenvio(msg?.campaign_id)) return;

  const registro = {
    campanha: msg.campaign_id,
    texto: msg.message_text,
    enviadaEm: Date.now(),
    reenviada: false,
  };

  for (const variante of variantesDoTelefone(telefone)) {
    ultimaCampanhaPorTelefone.set(variante, registro);
  }
}

function campanhaRecemEnviada(telefone) {
  for (const variante of variantesDoTelefone(telefone)) {
    const registro = ultimaCampanhaPorTelefone.get(variante);
    if (registro) return registro;
  }
  return null;
}

// Frases de mensagem automatica, ja normalizadas (sem acento e sem pontuacao).
// Tiradas das automaticas que chegaram de verdade: Hele Doceria, Sublime
// Pedaco, MALLU CAKES, Luh Fatarelli, Bololandia, Madaru Pudins, Biadeiros,
// Tentacao Doce, Confeitaria M&M.
//
// As FORTES sozinhas bastam. As FRACAS so contam em dupla: "obrigada, em breve
// eu cadastro" e gente de verdade, e reenviar a boas-vindas para ela seria
// atropelar a resposta.
// "obrigada pelo contato" saiu daqui e foi para as FRACAS em 16/11/2026: a
// Vitoria respondeu "Obrigada pelo contato, pretendendo configurar as receitas
// hoje mesmo" e levou a boas-vindas de novo. Gente de verdade tambem fala isso.
const SINAIS_FORTES_DE_AUTOMATICA = [
  /\bagradece(mos)? (o |seu |sua |pelo |pela )?(contato|mensagem)/,
  /\b(como|em que) (podemos|posso) (te |lhe )?ajudar/,
  /\bseja (muito )?bem vind/,
  /\batendimento humanizado/,
  /\bentraremos em contato/,
  /\bdeixe? (seu|o seu|sua) recado/,
  /\b(responderemos|retornaremos)\b/,
];

const SINAIS_FRACOS_DE_AUTOMATICA = [
  /\bem breve\b/,
  /\bassim que possivel/,
  /\bmais rapido possivel/,
  /\baguarde\b/,
  /\bhorario de atendimento/,
  /\bagilizar (o |seu )?atendimento/,
  /\bfaca seu pedido/,
  /\bcardapio\b/,
  /\borcamento\b/,
  /\bobrigad[oa] (pelo|por entrar em) contato/,
];

// Quem fala do nosso app e gente: atendimento automatico de confeitaria nao
// fala em configurar receita, assinatura ou Receitech. Testado nas 649
// mensagens recebidas ate 16/11/2026: nenhuma automatica de verdade usa isso.
const SINAIS_DE_GENTE = /\b(receitech|pretend\w*|configur\w*|assinatura|aplicativo)\b/;

function pareceRespostaAutomatica(normalizado) {
  const texto = String(normalizado || "");
  if (SINAIS_DE_GENTE.test(texto)) return false;
  if (SINAIS_FORTES_DE_AUTOMATICA.some((r) => r.test(texto))) return true;
  return SINAIS_FRACOS_DE_AUTOMATICA.filter((r) => r.test(texto)).length >= 2;
}

async function reenviarSeForRespostaAutomatica(sock, feedbackDb, msg, phone, jid, text, normalizado, quemMandou) {
  const campanha = campanhaRecemEnviada(phone);
  if (!campanha || campanha.reenviada) return false;
  if (Date.now() - campanha.enviadaEm > JANELA_RESPOSTA_AUTOMATICA_MS) return false;
  if (!pareceRespostaAutomatica(normalizado)) return false;

  // Marca ANTES de enfileirar: se a conta mandar duas automaticas seguidas
  // (saudacao e menu), so a primeira reenvia.
  campanha.reenviada = true;

  await registrarMensagemRecebida(feedbackDb, msg, phone, text, normalizado, "resposta_automatica");
  await enfileirarRespostaAutomatica(feedbackDb, jid, phone, campanha.texto, "reenvio_apos_automatica");

  console.log(
    `[reenvio] ${quemMandou} respondeu com mensagem automatica; reenviando ${campanha.campanha} (uma vez).`,
  );

  avisarCelular(
    `Reenviei a mensagem para ${quemMandou}`,
    `A resposta foi o atendimento automatico dela ("${encurtar(text, 80)}"). ` +
      `Mandei de novo a mensagem de ${campanha.campanha}, uma vez so.`,
    { tags: "repeat" },
  );

  await processarRespostasPendentes(sock, feedbackDb);
  return true;
}

// Importante: esta funcao NAO pode ser bloqueada durante o encerramento.
// O Baileys confirma o recebimento para o WhatsApp antes de entregar a
// mensagem aqui, entao o que for descartado nao volta. Se ignorassemos
// mensagens durante a parada, um pedido de "PARE" poderia se perder e a
// pessoa voltaria a receber campanha. Registramos tudo normalmente; quem
// segura o envio da resposta e o processarRespostasPendentes, que deixa a
// resposta como 'pending' para sair na proxima subida do bot.
async function lidarComMensagemRecebida(sock, feedbackDb, msg, tipoUpsert) {
  // Mensagem que SAIU deste WhatsApp: ou fomos nos, ou foi ela respondendo pelo
  // celular. Nos dois casos aquele contato ja foi atendido, e continuar
  // cobrando resposta seria implicancia.
  if (msg.key.fromMe) {
    try {
      if (ehConversaIndividual(msg.key.remoteJid)) {
        // Usa o MESMO resolvedor das mensagens que chegam. O caminho anterior
        // arrancava os digitos do jid na marra, e isso quebra em dois casos
        // reais: jid no formato "@lid", onde os digitos sao um id interno e
        // nao o telefone, e jid com o aparelho junto ("...:12@s.whatsapp.net").
        const { telefone } = await telefoneDeQuemMandou(sock, msg);

        const fechadas = telefone
          ? fecharPendenciasDoContato(telefone, "respondida por fora")
          : 0;

        // Guarda o TEXTO da mensagem que voce mandou pelo celular. Sem isto o
        // historico ficava pela metade: mostrava campanha e resposta aprovada
        // aqui, e nao mostrava o que voce falou pelo aparelho. Em 28/08/2026
        // isso me fez escrever para uma cliente sem saber que voce ja tinha
        // respondido a mesma coisa por audio.
        //
        // So para contato conhecido do sistema: o WhatsApp e o mesmo da vida
        // pessoal dela.
        if (telefone && contatoConhecidoDoSistema(telefone)) {
          let texto = extrairTextoMensagem(msg);

          if (!texto) {
            const { etiqueta } = descreverMensagemSemTexto(msg);
            texto = etiqueta;
          }

          try {
            await registrarMensagemQueVoceMandou(feedbackDb, msg, telefone, texto);
          } catch (erro) {
            console.log(
              `[por fora] nao consegui guardar o texto: ${erro?.message || erro}`,
            );
          }
        }

        // Este ramo era mudo. Quando falhava, falhava sem deixar nada, e a
        // unica pista era a pendencia continuar aberta.
        console.log(
          `[por fora] voce respondeu ${telefone || msg.key.remoteJid}; ${fechadas} pendencia(s) fechada(s)`,
        );
      }
    } catch (erro) {
      console.log(`[por fora] falhei ao fechar a pendencia: ${erro?.message || erro}`);
    }
    return;
  }

  const jidOriginal = msg.key.remoteJid;

  if (!ehConversaIndividual(jidOriginal)) {
    // Grupos, status e canais entram aqui. Registramos no log para que um
    // descarte nunca mais passe despercebido, como aconteceu com o "@lid".
    console.log(`[recebida] ignorada (nao e conversa individual): ${jidOriginal}`);
    return;
  }

  // O WhatsApp reenvia historico quando o aparelho sincroniza, e isso chega
  // pelo MESMO caminho de uma mensagem nova. Sem separar os dois, uma
  // sincronizacao virava enxurrada de avisos repetidos no celular dela.
  // 'notify' e mensagem nova de verdade; 'append' e sincronizacao.
  //
  // NAO filtramos por horario da mensagem, de proposito: o que chega depois de
  // uma queda tambem e antigo, e sao justamente as mensagens que ela mais
  // precisa ver. Quem separa novo de repetido aqui e o id, nao o relogio.
  if (tipoUpsert && tipoUpsert !== "notify") {
    console.log(`[recebida] ignorada (sincronizacao de historico, tipo=${tipoUpsert})`);
    return;
  }

  // LER ANTES DE DECIDIR SE JA VIMOS. A ordem importa e ela e o conserto de
  // 21/09/2026: e a leitura que diz se esta entrega vale mais do que a
  // anterior. Marcando antes, uma entrega que nao decifrou matava o reenvio
  // decifrado do mesmo id, e a mensagem da cliente sumia.
  //
  // Mensagem sem texto NAO pode ser descartada. Ela ganha uma etiqueta honesta
  // e segue o fluxo inteiro: registro, bloqueio de campanha e aviso.
  let text = extrairTextoMensagem(msg);
  let semTexto = false;
  let ilegivel = false;

  if (!text) {
    const { etiqueta, tecnico } = descreverMensagemSemTexto(msg);

    if (tecnico) {
      console.log(`[recebida] ignorada (ruido tecnico ${etiqueta}) de ${jidOriginal}`);
      return;
    }

    text = etiqueta;
    semTexto = true;
    ilegivel = etiqueta === MARCA_ILEGIVEL;
  }

  const visto = await comoFoiVista(feedbackDb, msg.key.id);

  if (devoIgnorarPorRepeticao(visto, ilegivel)) {
    console.log(`[recebida] ignorada (ja vista antes): ${msg.key.id}`);
    return;
  }

  if (visto === "ilegivel") {
    console.log(
      `[recebida] ${msg.key.id} voltou legivel; a entrega anterior tinha vindo vazia`,
    );
    substituirPendenciaIlegivel(msg.key.id);
  }

  marcarComoVista(msg.key.id, ilegivel);

  // Serve de prova de vida real: uma conexao que diz "aberta" mas nao entrega
  // mensagem nenhuma por muito tempo e um sintoma que o vigia pode olhar.
  ultimaMensagemRecebidaEm = new Date().toISOString();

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

  // Registro no banco ANTES de qualquer regra: e o que faz a mensagem existir
  // entre reinicios, e e a memoria que impede o mesmo aviso de sair duas vezes
  // se o WhatsApp reentregar. As regras abaixo regravam a linha com o rule_id.
  try {
    await registrarMensagemRecebida(feedbackDb, msg, phone, text, normalized, null);
  } catch (erro) {
    console.log(`[recebida] falha ao registrar no banco: ${erro?.message || erro}`);
  }

  // Audio, foto e figurinha nao passam pelas regras de atendimento: a etiqueta
  // ("[audio]") nao e o que a pessoa disse, e casar regra em cima dela seria
  // responder a uma mensagem que ninguem leu.
  if (semTexto) {
    // Ate 28/08/2026 aqui havia so o log e um `return`. O texto dizia "precisa
    // de voce", mas a PENDENCIA, que e o que faz a mensagem aparecer no painel
    // e contar no lembrete de 30 em 30 minutos, nascia mais abaixo e nunca era
    // criada. Resultado: quem mandava audio sumia da tela dela. Ficava no banco
    // e no aviso do celular, e em lugar nenhum que dissesse "isto ainda espera
    // voce". Descoberto quando uma cliente mandou tres audios seguidos e o
    // painel continuou dizendo que nao havia nada esperando.
    //
    // Reacao da cliente ("[reagiu com <emoji>]") NAO vira pendencia. Pendencia e
    // para o que espera decisao sua, e nao existe decisao a tomar num coracao.
    // Ela continua registrada no banco e continua avisando no seu celular.
    //
    // Isto e conserto de um erro meu: em 31/08 eu fiz toda mensagem sem texto
    // virar pendencia, para o audio parar de sumir, e reacao entrou junto sem
    // querer. No dia seguinte uma cliente reagiu com coracao e o painel passou
    // a cobrar resposta por isso.
    if (desembrulharMensagem(msg?.message)?.reactionMessage) {
      console.log(
        `[recebida] ${quemMandou} ${text}; registrado, mas nao vira pendencia (reacao nao pede resposta)`,
      );
      return;
    }

    // A pendencia nasce SEM rascunho de proposito: a etiqueta ("[audio]") nao e
    // o que a pessoa disse, e escrever rascunho em cima dela seria chute.
    registrarPendencia({
      id: `${Date.now()}-${randomUUID().slice(0, 8)}`,
      status: "aberta",
      tipo: "midia",
      nome: msg.pushName || null,
      telefone: phone,
      jid,
      recebido: text,
      mensagemId: msg.key?.id || null,
      quando: new Date().toISOString(),
      contexto: null,
      rascunho: null,
    });

    console.log(
      `[recebida] ${quemMandou} mandou ${text}; pendencia criada, precisa de voce ouvir`,
    );
    return;
  }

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

      // Este e o unico caso em que o bot decide sozinho, e a decisao e
      // dificil de desfazer: a pessoa para de receber tudo. Entao ela e
      // avisada com o texto exato que saiu e com o caminho da volta.
      avisarCelular(
        `Descadastrei ${quemMandou}`,
        `Ela respondeu "${encurtar(text, 60)}" e saiu da lista.\n\n` +
          `O que ela vai receber:\n${optOutRule.confirmationText}\n\n` +
          "Se foi engano, me fala no chat que eu desfaco.",
        { prioridade: 4, tags: "no_entry" },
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

  // Atendimento automatico de conta comercial respondendo a boas-vindas ou ao
  // cupom: reenvia uma vez e nao vira pendencia (nao ha decisao a tomar).
  if (
    await reenviarSeForRespostaAutomatica(sock, feedbackDb, msg, phone, jid, text, normalized, quemMandou)
  ) {
    return;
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

  // Sem regra que case: e a esmagadora maioria das mensagens de verdade. Antes
  // isto era um `return` seco e a mensagem morria aqui.
  if (!match.rule || !match.result?.text) {
    registrarPendencia({
      id: `${Date.now()}-${randomUUID().slice(0, 8)}`,
      status: "aberta",
      // "ilegivel" e diferente de "midia", e a diferenca custou tempo em
      // 21/09/2026: a pendencia da Valeria dizia "midia" e a Luana foi olhar a
      // conversa, onde nao havia midia nenhuma. Nao havia mesmo: era uma
      // mensagem que nao decifrou. Chamar as duas coisas pelo mesmo nome manda
      // ela procurar o que nao existe.
      tipo: ilegivel ? "ilegivel" : semTexto ? "midia" : "mensagem",
      nome: msg.pushName || null,
      telefone: phone,
      jid,
      recebido: text,
      // O id da mensagem original. Sem ele nao da para REAGIR depois: a reacao
      // precisa apontar para a mensagem exata, e ate 22/08/2026 esse id so ia
      // para o banco, que fica trancado enquanto o bot roda.
      mensagemId: msg.key?.id || null,
      quando: new Date().toISOString(),
      contexto: null,
      rascunho: null,
    });

    console.log(`[pendencia] nova, de ${quemMandou}`);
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
// ("(81) 90000-0000") e aqui ele chega so com digitos ("5581900000000").
//
// Usa a mesma chave do resto do sistema (gold.whatsapp_phone_key, definida no
// setup.sql do motor). A normalizacao anterior nao tratava o nono digito, entao
// quem recebeu campanha num numero gravado sem o 9 nao casava com o mesmo
// numero gravado com o 9, e o intervalo minimo de 24h nao pegava: dava para a
// mesma pessoa receber duas campanhas no mesmo dia.
const MESMO_TELEFONE = `
        gold.whatsapp_phone_key(q.phone) = gold.whatsapp_phone_key(?)`;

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

// normalizarNumero mora em telefone.js: e la que fica a regra de numero do
// Brasil e de fora (com "+" e codigo do pais), igual no bot e no supervisor.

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

  // Retoma o ritmo e a lista de telefones do dia ANTES de qualquer envio: sem
  // isso, todo reinicio comecava do zero e podia dobrar o ritmo da hora.
  carregarRitmo();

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
    // 'silent' jogava fora TODO erro interno da biblioteca. Existia uma faixa
    // inteira de perda de mensagem que acontecia antes do nosso codigo ser
    // chamado e era 100% invisivel: o bot.log parecia um dia normal.
    // 'warn' deixa passar erro e aviso, sem o ruido de debug.
    logger: P({ level: "warn" }),
    browser: ["Chrome (Linux)", "", ""],
    // O padrao do Baileys e TRUE: o bot se anuncia como aparelho ATIVO assim
    // que conecta, e nunca mais volta a "ausente". O WhatsApp entao trata a
    // conta como aberta em outro aparelho e PARA de empurrar notificacao para
    // o celular da Luana - foi assim que a notificacao nativa, que sempre
    // funcionou, foi trocada em silencio pelo aviso do ntfy.
    // Com false o bot continua recebendo tudo, e o celular volta a apitar.
    markOnlineOnConnect: false,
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

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    for (const msg of messages || []) {
      // Contamos as mensagens em processamento para que o encerramento
      // espere elas terminarem antes de fechar os bancos.
      mensagensRecebidasEmProcessamento++;
      obterFeedbackDbAtual()
        .then((db) => lidarComMensagemRecebida(sock, db, msg, type))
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

      estadoDaConexao = "aberta";
      iniciarBatimento();

      if (!workerStarted) {
        workerStarted = true;

        // Antes de qualquer envio novo: conferir se alguma resposta ficou
        // presa no meio do caminho da vez passada. Nada e reenviado sozinho.
        conferirRespostasInterrompidas(feedbackDb).catch((erro) =>
          console.log(`[boot] conferencia de interrompidas falhou: ${erro?.message || erro}`),
        );

        iniciarWorker(sock, dw, feedbackDb);
      }
    }

    if (connection === "close") {
      if (pararSolicitado) {
        console.log("[parada] Conexao fechada durante o encerramento.");
        return;
      }

      console.log("Conexão fechada:", lastDisconnect?.error?.message);

      // O batimento passa a dizer "fechada" na hora, sem esperar o proximo
      // ciclo de 30s: quem vigia precisa saber disso o quanto antes.
      estadoDaConexao = "fechada";
      escreverBatimento();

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

// Retrato da rodada de campanha, para o aviso agregado do fim. Antes, o fim da
// rodada nao dizia nada: dava para a rodada inteira terminar torta e o unico
// sinal ser uma linha perdida no log.
function novaRodadaCampanha() {
  return {
    enviadas: 0,
    semConfirmacao: 0,
    falhas: [],
    adiadasPorPendencia: 0,
    tetosAtingidos: [],
  };
}

let rodadaCampanha = novaRodadaCampanha();

function avisarResumoDaRodada(r) {
  // Rodada que nao mexeu em nada nao vira aviso. Encher o celular dela de
  // "0 enviadas" a cada ciclo faria o aviso perder o valor justamente quando
  // ele importa.
  //
  // ADIAR NAO ENTRA NESTA CONTA, desde 19/09/2026. Adiar por pendencia nao e um
  // acontecimento, e um ESTADO PARADO: enquanto a pendencia existir, toda
  // rodada vai adiar a mesma mensagem e avisar de novo, sem nada de novo para
  // dizer. Em 19/09 a Hele Doceria, uma conta comercial com atendimento
  // automatico, respondeu a campanha sozinha; a pendencia ficou aberta e o
  // celular dela recebeu 73 avisos em 6 horas, um a cada 5 minutos, todos
  // iguais. E a pendencia em si ela ja e cobrada de 30 em 30 minutos pelo
  // supervisor, entao o aviso daqui nem informacao nova trazia.
  //
  // A linha do adiamento continua aparecendo no resumo; ela so deixou de ser
  // motivo para existir um resumo.
  const houveAcontecimento =
    r.enviadas || r.semConfirmacao || r.falhas.length || r.tetosAtingidos.length;

  if (!houveAcontecimento) {
    return;
  }

  const linhas = [];

  if (r.enviadas) {
    linhas.push(`${r.enviadas} enviada(s), confirmada(s) pelo WhatsApp`);
  }

  if (r.semConfirmacao) {
    linhas.push(
      `${r.semConfirmacao} sairam SEM confirmacao do WhatsApp. Nao reenvio (duplicaria), mas nao posso garantir que chegaram.`,
    );
  }

  if (r.falhas.length) {
    const porMotivo = new Map();

    for (const f of r.falhas) {
      porMotivo.set(f.motivo, (porMotivo.get(f.motivo) || 0) + 1);
    }

    linhas.push("");
    linhas.push(`${r.falhas.length} nao sairam:`);

    for (const [motivo, quantas] of porMotivo) {
      linhas.push(`  ${quantas}x ${motivo}`);
    }
  }

  if (r.adiadasPorPendencia) {
    linhas.push(
      `${r.adiadasPorPendencia} adiada(s): a pessoa esta esperando resposta sua. Saem depois que a pendencia for resolvida.`,
    );
  }

  for (const teto of r.tetosAtingidos) {
    linhas.push(`Chegou no teto do dia (${teto}). O resto sai amanha.`);
  }

  const houveProblema = r.semConfirmacao > 0 || r.falhas.length > 0;

  avisarCelular(
    houveProblema
      ? "Rodada de campanha terminou com pendencia"
      : "Rodada de campanha terminou",
    linhas.join("\n"),
    houveProblema
      ? { prioridade: 4, tags: "warning" }
      : { tags: "envelope" },
  );
}

// A rodada tem varias saidas (janela fechou, pausa, erro). O resumo sai no
// finally para nao depender de lembrar de chamar em cada uma delas.
async function processarFila(sock, dw, feedbackDb) {
  rodadaCampanha = novaRodadaCampanha();

  try {
    return await processarFilaInterno(sock, dw, feedbackDb);
  } finally {
    avisarResumoDaRodada(rodadaCampanha);
  }
}

async function processarFilaInterno(sock, dw, feedbackDb) {
  // A sincronizacao interna falhou em algum ciclo anterior. Enquanto ela nao
  // voltar, nao da para saber com seguranca quem ja recebeu, e mandar campanha
  // as cegas e como a duplicidade de agosto comecou.
  if (campanhaBloqueadaPorReconcile) {
    console.log(
      "[reconcile] campanha bloqueada (sincronizacao interna falhou). Respostas seguem normais.",
    );
    return false;
  }

  // Perfil e contador compartilhados com as respostas, para que o ritmo
  // total do numero respeite os limites, e nao cada fluxo isoladamente.
  const perfilCadencia = cadenciaDaSessao();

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

  let mensagens = await buscarMensagensPendentes(dw);

  if (!mensagens || mensagens.length === 0) {
    console.log("Fila vazia.");
    return false;
  }

  let enviosComSucesso = 0;
  const jaAvisadasComoRegistradas = new Set();

  // A rodada nao passa uma vez so pela lista: depois de CADA envio ela rele a
  // fila e recomeca do topo. Com 3 a 8 min entre mensagens, uma passada pode
  // durar horas, e quem foi segurado no comeco (boas-vindas antes das 2h, por
  // exemplo) so seria olhado de novo na rodada seguinte, que podia ser no
  // outro dia. A rodada termina quando uma passada inteira nao envia nada.
  passadas: while (true) {
  let index = 0;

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

    // Antes de qualquer conta que dependa do dia: o bot fica ligado por dias
    // seguidos e a meia-noite passa com ele de pe.
    garantirDiaAtualDoRitmo();

    index++;

    // Tetos do dia, um para as boas-vindas e outro para o resto. Bater num
    // deles PULA a mensagem (ela continua na fila, sai amanha), mas nao para
    // a rodada: as outras campanhas seguem andando.
    const ehBoasVindas = msg.campaign_id === CAMPANHA_BOAS_VINDAS;

    if (ehBoasVindas && boasVindasDoDia.size >= TETO_DIARIO_BOAS_VINDAS) {
      if (!tetosAvisadosNoDia.has("boas-vindas")) {
        tetosAvisadosNoDia.add("boas-vindas");
        console.log(
          `Teto diario das boas-vindas atingido: ${boasVindasDoDia.size} de ${TETO_DIARIO_BOAS_VINDAS} hoje. As outras saem amanha a partir das ${CADENCE_CONFIG.sendingWindow.startHour}h.`,
        );
        rodadaCampanha.tetosAtingidos.push(
          `boas-vindas: ${TETO_DIARIO_BOAS_VINDAS} hoje`,
        );
      }
      continue;
    }

    if (!ehBoasVindas && contarOutrasCampanhasDoDia() >= TETO_DIARIO_CAMPANHA) {
      if (!tetosAvisadosNoDia.has("campanhas")) {
        tetosAvisadosNoDia.add("campanhas");
        console.log(
          `Teto diario das outras campanhas atingido: ${contarOutrasCampanhasDoDia()} de ${TETO_DIARIO_CAMPANHA} telefones hoje. O resto espera amanha.`,
        );
        rodadaCampanha.tetosAtingidos.push(
          `outras campanhas: ${TETO_DIARIO_CAMPANHA} telefones hoje`,
        );
      }
      continue;
    }

    // As outras campanhas continuam comecando as 10h. A janela abre as 9h so
    // por causa das boas-vindas.
    if (!ehBoasVindas && new Date().getHours() < CAMPANHAS_A_PARTIR_DAS) {
      continue;
    }

    // Boas-vindas so 2h depois do cadastro. Continua pendente e sai sozinha
    // numa rodada seguinte (o ciclo volta a olhar a fila a cada poucos minutos).
    const liberaEm = boasVindasLiberaEm(msg);
    if (liberaEm) {
      if (!jaAvisadasComoRegistradas.has(`libera:${msg.id}`)) {
        jaAvisadasComoRegistradas.add(`libera:${msg.id}`);
        console.log(
          `Boas-vindas ${msg.id}: cadastro recente, libera as ${formatarTimestampLocal(liberaEm)}.`,
        );
      }
      continue;
    }

    try {
      const resultadoRegistrado = await buscarResultadoRegistrado(
        feedbackDb,
        msg.id,
      );

      if (resultadoRegistrado) {
        // Com a fila relida a cada envio, a mesma mensagem ja tratada passa
        // aqui varias vezes na rodada: a linha sai so na primeira.
        if (!jaAvisadasComoRegistradas.has(msg.id)) {
          jaAvisadasComoRegistradas.add(msg.id);
          console.log(
            `Mensagem ${msg.id} ja registrada no bot_feedback como ${resultadoRegistrado.status}; pulando para evitar duplicidade.`,
          );
        }
        continue;
      }

      console.log(`[${index}/${mensagens.length}] Preparando envio`);

      await processarRespostasPendentes(sock, feedbackDb);

      if (!dentroDaJanelaDeEnvio()) {
        console.log("Campanha pausada porque a janela de envio acabou.");
        return true;
      }

      const numeroNormalizado = normalizarNumero(msg.phone);

      if (!numeroNormalizado) {
        console.log("Numero invalido:", msg.phone);

        // Isto queima a campanha da pessoa para sempre, entao tem que aparecer
        // no resumo em vez de morrer no log. Depois da correcao do 9o digito,
        // o que sobra aqui e numero realmente inutilizavel (fixo ou lixo).
        rodadaCampanha.falhas.push({
          id: msg.id,
          motivo: `numero invalido no cadastro (${msg.phone})`,
        });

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

      // Nada e registrado aqui: a mensagem continua pendente e sai depois que
      // voce resolver a pendencia. Registrar falha tiraria a pessoa da campanha
      // para sempre, e o "erro" dela foi ter escrito para voce.
      if (contatoComPendenciaAberta(numeroNormalizado)) {
        console.log(
          `Contato ${numeroNormalizado} tem pendencia aberta esperando voce; campanha adiada.`,
        );
        rodadaCampanha.adiadasPorPendencia++;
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

      // Teto de numeros novos do dia. Vem ANTES de verificarNumeroWhatsApp: a
      // propria consulta "esse numero tem WhatsApp?" ja e um contato com
      // numero desconhecido, e nao deve acontecer depois do teto batido.
      const numeroNovo = !(await jaEscreveuPraGente(feedbackDb, numeroNormalizado));

      if (numeroNovo && numerosNovosDoDia.size >= TETO_DIARIO_NUMEROS_NOVOS) {
        if (!tetosAvisadosNoDia.has("numeros-novos")) {
          tetosAvisadosNoDia.add("numeros-novos");
          console.log(
            `Teto diario de numeros novos atingido: ${numerosNovosDoDia.size} de ${TETO_DIARIO_NUMEROS_NOVOS} hoje. O resto espera amanha.`,
          );
          rodadaCampanha.tetosAtingidos.push(
            `numeros novos: ${TETO_DIARIO_NUMEROS_NOVOS} hoje`,
          );
        }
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

      // No lugar do limite por hora (que ela nao quer) e do delay curto depois
      // de cada envio: o intervalo sorteado de 3 a 8 min desde a ultima
      // campanha. Fica aqui, depois de todas as checagens que pulam a
      // mensagem, para nao esperar a toa por quem nem vai receber.
      const podeContinuarAposIntervalo = await esperarIntervaloEntreCampanhas();

      if (podeContinuarAposIntervalo === false) {
        return true;
      }

      // A espera pode ter sido de 8 minutos: a pessoa pode ter escrito nesse
      // meio tempo, e ai ela tem que ser respondida antes de receber campanha.
      if (contatoComPendenciaAberta(numeroNormalizado)) {
        console.log(
          `Contato ${numeroNormalizado} escreveu durante o intervalo; campanha adiada.`,
        );
        rodadaCampanha.adiadasPorPendencia++;
        continue;
      }

      console.log(
        `Enviando mensagem ${msg.id} para ${numeroNormalizado} (${String(msg.message_text || "").length} caracteres)`,
      );

      // Checagens de pausa em TRES momentos: antes de digitar, e de novo
      // logo antes de mandar. A digitacao simulada leva ate 20s, e voce
      // pode abrir o WhatsApp exatamente nesse intervalo.
      let abortadoPorPausa = false;
      let resultadoEnvio = null;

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

        // Lembrado ANTES de mandar, e nao depois: a automatica da conta
        // comercial chega em 1 a 5 segundos, antes da confirmacao do envio
        // voltar. Lembrando depois, ela ja tinha passado sem ser reconhecida.
        lembrarCampanhaEnviada(numeroNormalizado, msg);

        resultadoEnvio = await enviarMensagemComConfirmacao(atual, jid, {
          text: msg.message_text,
        });
      });

      if (abortadoPorPausa) {
        console.log(
          "Envios pausados no ultimo instante: NAO enviei. A mensagem continua na fila.",
        );
        return true;
      }

      // Continua 'sent' mesmo sem confirmacao, de proposito: reenviar seria
      // duplicar. O que muda e que o motivo fica gravado e aparece no resumo,
      // em vez de virar sucesso silencioso.
      const semConfirmacao = resultadoEnvio?.confirmado === false;

      await registrarResultado(
        feedbackDb,
        msg.id,
        "sent",
        semConfirmacao ? MOTIVO_SEM_CONFIRMACAO : null,
      );

      if (semConfirmacao) {
        rodadaCampanha.semConfirmacao++;
        console.log(
          `Mensagem ${msg.id} saiu SEM confirmacao do WhatsApp (${resultadoEnvio?.motivoNaoConfirmado || "motivo nao informado"}).`,
        );
      } else {
        rodadaCampanha.enviadas++;
      }

      telefonesAtendidosNaSessao.add(numeroNormalizado);
      if (numeroNovo) numerosNovosDoDia.add(numeroNormalizado);
      enviosComSucesso++;
      registrarEnvioNaCadencia();
      registrarEnvioDeCampanha(msg, numeroNormalizado);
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

      // Sem pausa aqui: quem segura a proxima e o esperarIntervaloEntreCampanhas,
      // logo antes do proximo envio. Rele a fila e recomeca do topo.
      mensagens = await buscarMensagensPendentes(dw);
      continue passadas;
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

      // Problema nosso nao pode queimar a campanha de quem nem chegou a ser
      // incomodado. Nada e registrado: a mensagem continua pendente e volta na
      // proxima rodada, com a pessoa ainda elegivel.
      if (ehErroDoSistema(erro.message)) {
        console.log(
          "Erro do sistema, nao do destinatario. A mensagem continua pendente e ninguem perde a campanha.",
        );

        rodadaCampanha.falhas.push({
          id: msg.id,
          motivo: `problema nosso, a mensagem continua na fila (${erro.message})`,
        });

        // Seguir para a proxima so repetiria o mesmo erro. Encerramos a rodada
        // e tentamos de novo na proxima.
        return true;
      }

      rodadaCampanha.falhas.push({ id: msg.id, motivo: erro.message });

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

  // Passada inteira sem envio: nada mais sai nesta rodada.
  break;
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

  // Assina o batimento como "encerrado" antes de tudo: uma parada combinada
  // nao pode parecer queda para quem esta vigiando.
  pararBatimento();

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

// Busca no banco quem e essa cliente, para o rascunho nao ser escrito no vacuo.
// Roda no worker, e nao na chegada da mensagem: a recepcao tem que ser rapida, e
// aqui pode demorar sem atrapalhar ninguem.
async function enriquecerPendencias(dw, feedbackDb) {
  const abertas = lerPendencias().filter((p) => p.status === "aberta" && !p.contexto);
  if (!abertas.length) return;

  for (const pendencia of abertas) {
    const telefone = pendencia.telefone;
    if (!telefone) continue;

    const contexto = {
      montadoEm: new Date().toISOString(),
      cadastro: null,
      receitas: null,
      vendas: null,
      produtos: null,
      ultimaCampanha: null,
      historicoRecebido: [],
      historicoEnviado: [],
    };

    try {
      // Ancorado no FIM do numero, e nao em qualquer posicao. Os 8 ultimos
      // digitos sao o que sobrevive as variacoes de DDI e do nono digito.
      const finalDoNumero = String(telefone).replace(/\D/g, "").slice(-8);

      const perfil = await consultarSql(
        dw,
        `SELECT p.id, p.onboarding_completed, p.created_at
         FROM silver.profiles p
         WHERE right(regexp_replace(p.phone, '[^0-9]', '', 'g'), 8) = ?
         LIMIT 1`,
        finalDoNumero,
      );

      if (perfil.length) {
        const id = perfil[0].id;
        contexto.cadastro = {
          completou: Boolean(perfil[0].onboarding_completed),
          desde: perfil[0].created_at ? String(perfil[0].created_at).slice(0, 10) : null,
        };

        const conta = async (sql) => {
          try {
            const r = await consultarSql(dw, sql, id);
            return Number(r?.[0]?.n ?? 0);
          } catch {
            return null;
          }
        };

        contexto.receitas = await conta("SELECT count(*) AS n FROM silver.recipes WHERE user_id = ?");
        contexto.produtos = await conta("SELECT count(*) AS n FROM silver.products WHERE user_id = ?");
        contexto.vendas = await conta("SELECT count(*) AS n FROM silver.sales WHERE user_id = ?");
      }
    } catch (erro) {
      console.log(`[pendencia] nao consegui ler o cadastro de ${telefone}: ${erro?.message || erro}`);
    }

    // O que NOS mandamos para ela, com o texto exato. Sem isso, uma resposta
    // como "3" a uma campanha de seis opcoes e ilegivel.
    try {
      const enviadas = await consultarSql(
        dw,
        `SELECT campaign_id, sent_at,
                substr(replace(message_text, chr(10), ' '), 1, 400) AS texto
         FROM gold.whatsapp_message_log l
         INNER JOIN gold.whatsapp_message_queue q ON q.id = l.message_id
         WHERE right(regexp_replace(q.phone, '[^0-9]', '', 'g'), 8) = ?
         ORDER BY sent_at DESC LIMIT 3`,
        String(telefone).replace(/\D/g, "").slice(-8),
      );

      contexto.historicoEnviado = enviadas.map((e) => ({
        origem: "campanha",
        campanha: e.campaign_id,
        quando: e.sent_at ? String(e.sent_at).slice(0, 16) : null,
        texto: e.texto,
      }));

      if (enviadas.length) {
        contexto.ultimaCampanha = {
          nome: enviadas[0].campaign_id,
          quando: enviadas[0].sent_at ? String(enviadas[0].sent_at).slice(0, 16) : null,
        };
      }
    } catch (erro) {
      console.log(`[pendencia] nao consegui ler o historico de envio: ${erro?.message || erro}`);
    }

    // As respostas que ELA aprovou saem por outro caminho (auto_reply_queue, no
    // banco do bot) e ficavam de fora daqui: o historico mostrava so as
    // campanhas automaticas.
    //
    // O estrago era eu escrever para a cliente como se a conversa nunca tivesse
    // acontecido. Em 28/08/2026 uma cliente perguntou duas vezes se o app era
    // gratuito; a resposta ja tinha sido dada no dia anterior, e o contexto nao
    // sabia disso.
    try {
      const respostasNossas = await consultarSql(
        feedbackDb,
        `SELECT message_text, sent_at, rule_id
         FROM auto_reply_queue
         WHERE status = 'sent'
           AND right(regexp_replace(phone, '[^0-9]', '', 'g'), 8) = ?
         ORDER BY sent_at DESC LIMIT 5`,
        String(telefone).replace(/\D/g, "").slice(-8),
      );

      for (const r of respostasNossas) {
        contexto.historicoEnviado.push({
          origem: "resposta sua",
          campanha: r.rule_id || null,
          quando: r.sent_at ? String(r.sent_at).slice(0, 16) : null,
          texto: String(r.message_text || "")
            .replace(/\s+/g, " ")
            .slice(0, 400),
        });
      }

      // E o que ela mandou pelo proprio celular, que nao passa por fila
      // nenhuma. Sem esta parte o historico continua achando que a conversa
      // parou onde a ultima resposta aprovada saiu.
      const doCelular = await consultarSql(
        feedbackDb,
        `SELECT message_text, sent_at
         FROM outgoing_messages
         WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 8) = ?
         ORDER BY sent_at DESC LIMIT 5`,
        String(telefone).replace(/\D/g, "").slice(-8),
      );

      for (const m of doCelular) {
        contexto.historicoEnviado.push({
          origem: "voce pelo celular",
          campanha: null,
          quando: m.sent_at ? String(m.sent_at).slice(0, 16) : null,
          texto: String(m.message_text || "").replace(/\s+/g, " ").slice(0, 400),
        });
      }

      // Do mais novo para o mais antigo, misturando campanha e resposta: o que
      // importa para escrever e a ORDEM da conversa, nao de que tabela veio.
      contexto.historicoEnviado.sort((a, b) =>
        String(b.quando || "").localeCompare(String(a.quando || "")),
      );
      contexto.historicoEnviado = contexto.historicoEnviado.slice(0, 6);
    } catch (erro) {
      console.log(
        `[pendencia] nao consegui ler as respostas aprovadas: ${erro?.message || erro}`,
      );
    }

    // O que ela escreveu antes, para a resposta continuar a conversa.
    try {
      const recebidas = await consultarSql(
        feedbackDb,
        `SELECT message_text, received_at FROM incoming_messages
         WHERE phone = ? ORDER BY received_at DESC LIMIT 5`,
        telefone,
      );

      contexto.historicoRecebido = recebidas.map((r) => ({
        texto: r.message_text,
        quando: r.received_at ? String(r.received_at).slice(0, 16) : null,
      }));
    } catch (erro) {
      console.log(`[pendencia] nao consegui ler o historico recebido: ${erro?.message || erro}`);
    }

    pendencia.contexto = contexto;
    registrarPendencia(pendencia);
    console.log(`[pendencia] contexto montado para ${telefone}`);
  }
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

      // Se a campanha esta bloqueada, tenta destravar a cada volta: a falha
      // costuma ser passageira (banco em uso por um comando, por exemplo), e
      // ela nao deveria ter que pedir nada para as campanhas voltarem.
      if (campanhaBloqueadaPorReconcile) {
        try {
          await reconciliarFeedbackNoDw(dwAtual, feedbackDbAtual);
          campanhaBloqueadaPorReconcile = false;
          motivoDoModoDegradado = null;
          degradadoDesdeQuando = null;
          escreverBatimento();

          console.log("[reconcile] sincronizacao voltou; campanhas liberadas.");
          avisarCelular(
            "Campanhas liberadas de novo",
            "A sincronizacao interna voltou a funcionar sozinha. As campanhas seguem normalmente.",
            { tags: "white_check_mark" },
          );
        } catch (erro) {
          console.log(
            `[reconcile] ainda sem sincronizar (${erro?.message || erro}); campanha segue bloqueada.`,
          );
        }
      }

      await processarRespostasPendentes(sockAtual, feedbackDbAtual);

      // Pendencias novas ganham o contexto da cliente aqui, fora do caminho da
      // mensagem. Falhar nisto nao pode parar o ciclo: a pendencia continua
      // valendo sem contexto, so da mais trabalho na hora de escrever.
      try {
        await enriquecerPendencias(dwAtual, feedbackDbAtual);
      } catch (erro) {
        console.log(`[pendencia] enriquecimento falhou: ${erro?.message || erro}`);
      }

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
          // Antes daqui saia um process.exit(1): uma falha de reconcile
          // derrubava o bot inteiro, gastava uma das religadas do supervisor e
          // deixava a Luana sem receber mensagem nenhuma. O motivo original era
          // legitimo (nao reprocessar a fila e reenviar quem ja recebeu), mas a
          // resposta era grande demais para o problema.
          //
          // Agora: a campanha para, porque e ela que corre risco de reenvio. A
          // escuta continua de pe recebendo e respondendo, que e o que mais
          // importa para ela.
          campanhaBloqueadaPorReconcile = true;
          motivoDoModoDegradado = encurtar(String(erro?.message || erro), 120);
          degradadoDesdeQuando = new Date().toISOString();
          escreverBatimento();

          console.log("Erro: reconcile falhou apos processamento:", erro.message);
          console.log(
            "[reconcile] Campanha BLOQUEADA para nao reenviar quem ja recebeu. A escuta continua de pe.",
          );

          avisarCelular(
            "Parei as campanhas por seguranca",
            "A sincronizacao interna falhou, e insistir poderia mandar mensagem para quem ja recebeu.\n\n" +
              "As campanhas estao paradas. Voce continua recebendo mensagem de cliente e eu continuo respondendo.\n\n" +
              `Motivo tecnico: ${encurtar(String(erro?.message || erro), 120)}`,
            { prioridade: 4, tags: "warning" },
          );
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
