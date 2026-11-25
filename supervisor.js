// Supervisor do bot de WhatsApp.
//
// Ele nao toca no DuckDB e nao envia mensagem nenhuma. A unica funcao dele e
// ligar e desligar o bot com seguranca, e responder aos comandos que chegam
// do iPhone (via Tailscale).
//
// Por que existe: o bot segura o arquivo receitech.duckdb enquanto roda, e o
// DuckDB no Windows nao deixa dois processos abrirem o mesmo arquivo. Entao
// alguem precisa coordenar quem esta com o banco. Alem disso, no Windows o
// SIGTERM mata o bot na hora, sem encerramento seguro: por isso a parada e
// feita criando o arquivo PARAR.flag, que o bot vigia.

const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

// Carregar o .env pelo caminho do arquivo, e nao pela pasta atual: iniciado
// de outro diretorio (atalho, agendador), o .env nao seria encontrado e o
// erro apontaria para o problema errado ("token nao definido").
require("dotenv").config({ path: path.join(__dirname, ".env") });

// Lido DEPOIS do .env, de proposito. O avisos.js decide a pasta da fila na hora
// em que e lido, e nao na hora de usar. Lido antes, ele nao enxergava
// PASTA_SUGESTOES e caia no endereco reserva (AppData/ReceitechBot/avisos),
// enquanto o bot, que carrega o .env antes, gravava em dados/avisos. Eram duas
// filas: o supervisor esvaziava uma e o bot enchia a outra, entao aviso do bot
// que falhava na primeira tentativa nunca era tentado de novo. Achado em
// 10/09/2026, com 78 avisos parados na pasta errada, alguns de 27/08.
const filaDeAvisos = require("./avisos");
const { normalizarNumero } = require("./telefone");

// Config numerica com validacao: "60min" viraria NaN, e setTimeout(NaN)
// dispara na hora; listen(NaN) abriria uma porta aleatoria e o atalho do
// iPhone pararia de funcionar sem explicacao.
function numeroConfig(nome, padrao) {
  const bruto = process.env[nome];
  if (bruto === undefined || bruto === "") return padrao;

  const valor = Number(bruto);
  if (!Number.isFinite(valor)) {
    console.warn(
      `[supervisor] ${nome}="${bruto}" nao e um numero valido; usando ${padrao}.`,
    );
    return padrao;
  }

  return valor;
}

const BOT_DIR = __dirname;
const BOT_SCRIPT = path.join(BOT_DIR, "bot.js");
const STOP_FILE = process.env.STOP_FILE || path.join(BOT_DIR, "PARAR.flag");
const LOG_FILE = process.env.BOT_LOG_FILE || path.join(BOT_DIR, "bot.log");

const PORT = numeroConfig("SUPERVISOR_PORT", 8790);
// Por padrao ouvimos so no proprio computador. Coloque o IP do Tailscale em
// SUPERVISOR_BIND para o iPhone alcancar sem expor na rede de casa.
const BIND = process.env.SUPERVISOR_BIND || "127.0.0.1";
const TOKEN = process.env.SUPERVISOR_TOKEN || "";
const NTFY_SERVER = process.env.NTFY_SERVER || "https://ntfy.sh";
const NTFY_TOPIC = process.env.NTFY_TOPIC || "";
const PERGUNTAR_RELIGAR_MINUTOS = numeroConfig("RESTART_ASK_MINUTES", 60);
const URL_PUBLICA = process.env.SUPERVISOR_PUBLIC_URL || "";

// O bot tem um watchdog interno de 240s. Esperamos mais que isso antes de
// forcar, senao truncariamos justamente o encerramento seguro.
const ESPERA_PARADA_MS = 270000;
const MAX_LOG_BYTES = 5 * 1024 * 1024;

// O supervisor grava o proprio log, em vez de depender do redirecionamento
// (">>") do atalho que o Windows dispara no logon. Motivo: em 06/08/2026 o
// supervisor que subiu no boot rodou 19h sem deixar UMA linha no arquivo,
// enquanto o mesmo .vbs rodado a mao escrevia normalmente. Sem log no boot,
// uma falha justamente na hora de ligar o bot fica invisivel.
const SUPERVISOR_LOG_FILE =
  process.env.SUPERVISOR_LOG_FILE ||
  path.join(path.dirname(LOG_FILE), "supervisor.log");

let botProc = null;
let estado = "parado"; // parado | iniciando | rodando | parando
let estadoDesde = Date.now();
let ultimoMotivoParada = null;
let ultimaSaida = null;
let timerPerguntaReligar = null;
let aguardandoConfirmacaoReligar = false;

function agora() {
  return new Date().toISOString();
}

function escreverNoLogDoSupervisor(linha) {
  try {
    if (
      fs.existsSync(SUPERVISOR_LOG_FILE) &&
      fs.statSync(SUPERVISOR_LOG_FILE).size > MAX_LOG_BYTES
    ) {
      fs.renameSync(SUPERVISOR_LOG_FILE, `${SUPERVISOR_LOG_FILE}.old`);
    }

    fs.appendFileSync(SUPERVISOR_LOG_FILE, `${linha}\n`, "utf8");
  } catch {
    // Ficar sem log nao pode derrubar o supervisor: ele existe para manter o
    // bot de pe, e isso vale mais do que a anotacao.
  }
}

function log(msg) {
  const linha = `[${agora()}] [supervisor] ${msg}`;
  console.log(linha);
  escreverNoLogDoSupervisor(linha);
}

function definirEstado(novo) {
  if (estado === novo) return;
  estado = novo;
  estadoDesde = Date.now();
  log(`estado: ${novo}`);
}

// Atencao: NAO usar botProc.killed aqui. O Node marca "killed" assim que a
// chamada kill() e feita, nao quando o processo realmente morre. Usando
// killed, a confirmacao pos-kill retornaria na hora e diriamos "desligado"
// com o bot ainda vivo segurando o banco.
function botEstaVivo() {
  return (
    Boolean(botProc) && botProc.exitCode === null && botProc.signalCode === null
  );
}

function tempoNoEstado() {
  const segundos = Math.round((Date.now() - estadoDesde) / 1000);
  if (segundos < 60) return `${segundos}s`;
  const minutos = Math.floor(segundos / 60);
  if (minutos < 60) return `${minutos}min`;
  const horas = Math.floor(minutos / 60);
  return `${horas}h ${minutos % 60}min`;
}

// ============================================================
// NOTIFICACOES (ntfy)
// ============================================================

// Publicamos em JSON de proposito: titulo em cabecalho HTTP chega com os
// acentos quebrados, porque cabecalho nao carrega UTF-8.
async function notificar(titulo, mensagem, opcoes = {}) {
  if (!NTFY_TOPIC) return;

  // Grava na fila em disco antes de tentar publicar. Aqui moram os avisos mais
  // importantes do sistema ("nao consegui religar o bot", "a escuta caiu"), que
  // sao justamente os que se perdiam quando a rede tambem estava ruim.
  try {
    const r = await filaDeAvisos.avisar(titulo, mensagem, {
      ...opcoes,
      origem: "supervisor",
    });

    if (!r.ok) {
      log(`aviso nao saiu (${r.motivo}); esta na fila para tentar de novo`);
    }
  } catch (erro) {
    log(`aviso: falha inesperada na fila: ${erro?.message || erro}`);
  }
}

// Botao "Ligar bot" dentro da notificacao.
//
// ATENCAO: o ntfy.sh e um servidor publico de terceiros, e o botao carrega
// o token do supervisor. Por isso o botao so e incluido se voce ligar
// NTFY_BOTAO_LIGAR=true no .env. Por padrao a notificacao vem sem botao e
// voce liga pelo atalho do iPhone, que guarda o token localmente.
function acaoNtfy(rotulo, rota) {
  if (String(process.env.NTFY_BOTAO_LIGAR || "false").toLowerCase() !== "true") {
    return undefined;
  }

  if (!URL_PUBLICA || !TOKEN) return undefined;

  return [
    {
      action: "http",
      label: rotulo,
      url: `${URL_PUBLICA}${rota}`,
      method: "POST",
      headers: { "X-Token": TOKEN },
      clear: true,
    },
  ];
}

// Mantido com o nome antigo para nao mexer em quem chama (linha 551).
function acaoLigarBot() {
  return acaoNtfy("Ligar bot", "/ligar");
}

// ============================================================
// LIGAR / DESLIGAR
// ============================================================

function limparStopFile(motivo) {
  try {
    if (fs.existsSync(STOP_FILE)) {
      fs.unlinkSync(STOP_FILE);
      log(`PARAR.flag removido (${motivo})`);
    }
  } catch (erro) {
    log(`aviso ao remover PARAR.flag: ${erro?.message || erro}`);
  }
}

function abrirLog() {
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > MAX_LOG_BYTES) {
      fs.renameSync(LOG_FILE, `${LOG_FILE}.old`);
    }
  } catch (erro) {
    log(`aviso ao rotacionar log: ${erro?.message || erro}`);
  }

  return fs.openSync(LOG_FILE, "a");
}

async function ligarBot(origem, opcoes = {}) {
  if (botEstaVivo() || estado === "iniciando") {
    return { ok: false, mensagem: "O bot ja esta ligado." };
  }

  if (estado === "parando") {
    return {
      ok: false,
      mensagem: "O bot ainda esta encerrando. Tente de novo em instantes.",
    };
  }

  // A tranca do caso sem volta (item 1.3). Ela fica AQUI, e nao na rota, para
  // valer para todos: rota /ligar, reconcilio da intencao, horario da manha,
  // fim do motor e o vigia externo, que chama a rota /ligar e nunca manda
  // "forcar". E isso que impede o vigia de desfazer a decisao de parar: nao e
  // disciplina dele, e o supervisor recusando.
  const intencaoAtual = lerIntencao();

  if (intencaoAtual.bloqueada && !opcoes.forcar) {
    const msg =
      intencaoAtual.motivo === "sessao_invalida"
        ? "A escuta esta bloqueada porque a sessao do WhatsApp caiu de vez (deslogada ou em conflito). Religar nao resolve: e preciso parear de novo pelo QR. Depois de resolver, use o comando liberar."
        : `A escuta esta bloqueada (${intencaoAtual.motivo || "motivo nao registrado"}). Use o comando liberar para destravar de proposito.`;

    log(
      `ligar recusado: intencao bloqueada (${intencaoAtual.motivo}; pedido por ${origem})`,
    );
    return { ok: false, bloqueado: true, mensagem: msg };
  }

  if (opcoes.forcar && intencaoAtual.bloqueada) {
    log(`bloqueio desfeito de proposito (era ${intencaoAtual.motivo}; ${origem})`);
  }

  cancelarPerguntaReligar();
  cancelarReligada("ligar pedido");
  // Sobra de uma parada anterior faria o bot encerrar assim que subisse.
  limparStopFile("antes de ligar");

  // A intencao vale desde a INTENCAO, nao desde o resultado: se o spawn falhar,
  // "deveria estar ligada" continua sendo verdade e a checagem de minuto tenta
  // de novo. Era exatamente isso que faltava para o sistema se levantar sozinho.
  gravarIntencao({
    ligada: true,
    bloqueada: false,
    origem: `ligar: ${origem}`,
  });

  definirEstado("iniciando");
  log(`ligando o bot (pedido por: ${origem})`);

  let fd;
  try {
    fd = abrirLog();
  } catch (erro) {
    definirEstado("parado");
    return {
      ok: false,
      mensagem: `Nao consegui abrir o arquivo de log: ${erro?.message || erro}`,
    };
  }

  try {
    botProc = spawn(process.execPath, [BOT_SCRIPT], {
      cwd: BOT_DIR,
      stdio: ["ignore", fd, fd],
      windowsHide: true,
    });
  } catch (erro) {
    try {
      fs.closeSync(fd);
    } catch {}
    botProc = null;
    definirEstado("parado");
    return { ok: false, mensagem: `Falha ao iniciar: ${erro?.message || erro}` };
  }

  const pid = botProc.pid;
  // O evento 'error' pode chegar sem 'exit' (falha ao criar o processo).
  // Sem esta trava, um deles nao limparia o estado e o supervisor ficaria
  // achando que existe um bot vivo para sempre, recusando ligar e desligar.
  let jaFinalizado = false;

  botProc.on("spawn", () => {
    if (estado === "iniciando") {
      definirEstado("rodando");
    }
    log(`bot iniciado, PID ${pid}`);
  });

  botProc.on("error", (erro) => {
    log(`erro no processo do bot: ${erro?.message || erro}`);

    if (jaFinalizado) return;
    jaFinalizado = true;

    try {
      fs.closeSync(fd);
    } catch {}

    botProc = null;
    definirEstado("parado");
    notificar(
      "Nao consegui iniciar o bot",
      `Falha ao iniciar: ${erro?.message || erro}`,
      { prioridade: 4, tags: "warning" },
    );
  });

  botProc.on("exit", (code, signal) => {
    if (jaFinalizado) return;
    jaFinalizado = true;

    try {
      fs.closeSync(fd);
    } catch {}

    const saiuSozinho = estado !== "parando";
    ultimaSaida = { code, signal, quando: agora(), saiuSozinho };
    botProc = null;
    definirEstado("parado");
    log(`bot encerrou (code=${code}, signal=${signal}, sozinho=${saiuSozinho})`);

    if (saiuSozinho) {
      // O sinal importa: uma morte por sinal (taskkill, Restart Manager) chega
      // com code null e e "mataram de fora", nao queda da escuta.
      // E agora e async, porque pode notificar e gravar o bloqueio: sem o catch
      // uma falha aqui viraria unhandled rejection dentro do evento do processo.
      religarAposQueda(code, signal).catch((erro) =>
        log(`erro ao tratar a queda do bot: ${erro?.message || erro}`),
      );
    } else {
      agendarPerguntaReligar();
    }
  });

  return { ok: true, mensagem: `Bot ligado (PID ${pid}).` };
}

function aguardarSaidaDoBot(timeoutMs) {
  return new Promise((resolve) => {
    if (!botEstaVivo()) {
      resolve(true);
      return;
    }

    const proc = botProc;
    let pronto = false;

    const finalizar = (valor) => {
      if (pronto) return;
      pronto = true;
      clearTimeout(timer);
      proc.off("exit", aoSair);
      resolve(valor);
    };

    const aoSair = () => finalizar(true);
    const timer = setTimeout(() => finalizar(false), timeoutMs);

    proc.on("exit", aoSair);
  });
}

async function desligarBot(origem, opcoes = {}) {
  // Antes de qualquer coisa: se havia uma religada agendada, cancela.
  // Voce pediu para desligar, entao ele nao pode voltar sozinho depois.
  cancelarReligada(`desligar pedido por ${origem}`);

  // Quem desliga de proposito muda a intencao. Duas paradas NAO sao decisao
  // dela e por isso usam manterIntencao:
  //   1. o motor, que derruba a escuta so para abrir o banco e a devolve no fim;
  //   2. o encerramento do proprio supervisor, porque se isso e o Windows
  //      reiniciando, a escuta DEVE voltar quando a maquina voltar.
  // Sem essa separacao, uma rodada do motor apagaria justamente a informacao
  // que levanta o sistema depois de um reinicio.
  if (!opcoes.manterIntencao) {
    gravarIntencao({
      ligada: false,
      bloqueada: false,
      origem: `desligar: ${origem}`,
    });
  }

  if (!botEstaVivo()) {
    log(`pedido de desligar (${origem}): o bot ja estava desligado`);
    return { ok: true, mensagem: "O bot ja estava desligado." };
  }

  if (estado === "parando") {
    return { ok: true, mensagem: "O bot ja esta encerrando." };
  }

  definirEstado("parando");
  ultimoMotivoParada = origem;
  log(`desligando o bot (pedido por: ${origem})`);

  try {
    fs.writeFileSync(STOP_FILE, `parada pedida por ${origem} em ${agora()}\n`);
  } catch (erro) {
    definirEstado("rodando");
    return {
      ok: false,
      mensagem: `Nao consegui criar o arquivo de parada: ${erro?.message || erro}`,
    };
  }

  const encerrouSozinho = await aguardarSaidaDoBot(ESPERA_PARADA_MS);

  if (encerrouSozinho) {
    // Nao dizer "com seguranca" se ele na verdade morreu com erro no meio.
    if (ultimaSaida && ultimaSaida.code !== 0 && ultimaSaida.code !== null) {
      return {
        ok: true,
        mensagem: `O bot encerrou, mas com erro (codigo ${ultimaSaida.code}). Vale conferir o bot.log.`,
      };
    }

    return { ok: true, mensagem: "Bot desligado com seguranca." };
  }

  // Ultimo recurso: o encerramento seguro nao terminou no prazo. Matar aqui
  // e melhor do que deixar o banco travado, e o bot ja protege contra reenvio
  // usando o registro em bot_feedback.duckdb.
  log("o bot nao encerrou no prazo; forcando encerramento");
  limparStopFile("apos timeout");

  const pidTeimoso = botProc?.pid;

  try {
    botProc?.kill();
  } catch (erro) {
    log(`aviso ao forcar encerramento: ${erro?.message || erro}`);
  }

  let morreu = await aguardarSaidaDoBot(10000);

  // Se nem o kill resolveu, escalamos para o taskkill do Windows. Deixar um
  // bot vivo aqui seria pior: ele continuaria segurando o banco e o motor
  // nunca conseguiria rodar.
  if (!morreu && pidTeimoso) {
    log(`kill() nao resolveu; escalando para taskkill no PID ${pidTeimoso}`);

    try {
      spawn("taskkill", ["/F", "/T", "/PID", String(pidTeimoso)], {
        windowsHide: true,
      });
    } catch (erro) {
      log(`aviso no taskkill: ${erro?.message || erro}`);
    }

    morreu = await aguardarSaidaDoBot(10000);
  }

  if (!morreu) {
    await notificar(
      "Nao consegui encerrar o bot",
      `O bot (PID ${pidTeimoso}) nao encerrou. Ele ainda pode estar usando o banco, entao o motor vai falhar. Reinicie o computador ou encerre pelo Gerenciador de Tarefas.`,
      { prioridade: 5, tags: "rotating_light" },
    );

    return {
      ok: false,
      mensagem: `Nao consegui encerrar o bot (PID ${pidTeimoso}). Ele pode continuar usando o banco.`,
    };
  }

  await notificar(
    "Bot forcado a encerrar",
    "O encerramento seguro passou do prazo e o bot foi finalizado a forca. Vale conferir o bot.log.",
    { prioridade: 4, tags: "warning" },
  );

  return {
    ok: true,
    mensagem: "Bot encerrado a forca (passou do prazo do encerramento seguro).",
  };
}

// ============================================================
// PERGUNTAR SE PODE RELIGAR
// ============================================================

// ============================================================
// RELIGAR SOZINHO DEPOIS DE UMA QUEDA
// ============================================================
//
// "Sempre ligado" so e verdade se o bot voltar sozinho quando cai. O limite de
// 5 religadas fazia justamente o que a Fase 1 quer acabar: depois da 5a queda o
// supervisor cruzava os bracos com a escuta no chao. Quem separa "religar
// resolve" de "religar nunca resolve" agora e o CODIGO DE SAIDA, e nao um
// contador de quedas.
//
// CONTRATO COM O BOT (o lado do bot e a frente do bot.js):
//
//     0   parada combinada, encerrou direito
//    10   passageira: rede, socket, watchdog, limite interno de reconexao
//    20   sem volta: deslogada, conflito de sessao, sessao invalida
//    30   ambiente quebrado: banco em uso, reconcile falhando, .env faltando
//   outro tratado como passageiro, com o numero cru dentro do aviso
//
// Hoje o bot sai com 1 nos CINCO casos ruins: sessao encerrada pelo WhatsApp
// (bot.js:2945), conflito (bot.js:2938), reconcile falhado no boot
// (bot.js:2819) e depois de processar (bot.js:3454), limite interno de
// reconexao (bot.js:2984) e erro fatal de inicializacao (bot.js:2966). Religar
// resolve dois deles e nunca vai resolver os outros.
//
// CODIGOS DO WINDOWS, que nao sao decisao do bot (mataram ele de fora):
//   1073807364  0x40010004  encerrado no desligamento ou no logoff do Windows
//   3221225786  0xC000013A  Ctrl+C ou console fechado
//   3221225794  0xC0000142  falha de inicializacao de DLL (usuario deslogando)
// Foi o 1073807364 que apareceu em 14/08/2026 as 10:41.
const SAIDA_LIMPA = 0;
const SAIDA_PASSAGEIRA = 10;
const SAIDA_SEM_VOLTA = 20;
const SAIDA_AMBIENTE = 30;

const CODIGOS_DO_WINDOWS = new Set([1073807364, 3221225786, 3221225794]);

// Escada de espera, e NUNCA desistir de uma queda passageira.
const ESPERAS_RELIGADA_MS = [15000, 30000, 60000, 120000, 300000];
const JANELA_RELIGADAS_MS = 30 * 60 * 1000;
const ESPERA_QUEDA_DO_WINDOWS_MS = 5000;
const ESPERA_AMBIENTE_MS = 300000;
const MAX_QUEDAS_DE_AMBIENTE = 3;
const INTERVALO_MINIMO_AVISO_QUEDA_MS = 30 * 60 * 1000;

let quedasRecentes = [];
let timerReligar = null;
let ultimoAvisoDeQuedaEm = 0;

function esperaDaProximaReligada(quantasQuedas) {
  const i = Math.min(Math.max(quantasQuedas, 1) - 1, ESPERAS_RELIGADA_MS.length - 1);
  return ESPERAS_RELIGADA_MS[i];
}

function classificarSaida(code, signal) {
  if (signal) return "do_windows"; // kill(), taskkill, Restart Manager
  if (code === null) return "do_windows";
  if (CODIGOS_DO_WINDOWS.has(code)) return "do_windows";
  if (code === SAIDA_LIMPA) return "limpa";
  if (code === SAIDA_PASSAGEIRA) return "passageira";
  if (code === SAIDA_SEM_VOLTA) return "sem_volta";
  if (code === SAIDA_AMBIENTE) return "ambiente";
  return "desconhecida";
}

// Le so o fim do arquivo: bot.log pode ter 5 MB e ler tudo por causa de duas
// frases seria desperdicio.
function fimDoArquivo(caminho, bytes) {
  let fd;
  try {
    fd = fs.openSync(caminho, "r");
    const tamanho = fs.fstatSync(fd).size;
    const quanto = Math.min(bytes, tamanho);
    const buffer = Buffer.alloc(quanto);
    fs.readSync(fd, buffer, 0, quanto, tamanho - quanto);
    return buffer.toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

// PONTE enquanto o bot ainda sai com 1 para tudo. As duas mortes sem volta
// deixam uma frase inconfundivel nas ultimas linhas do log, imediatamente antes
// do process.exit. Assim o supervisor ja sabe separar as quedas HOJE, sem
// esperar a mudanca do lado do bot.
const FRASES_SEM_VOLTA = [
  "Sessao encerrada pelo WhatsApp",
  "Conflito de sessao detectado",
];

function pistaDeSessaoMortaNoLog() {
  const fim = fimDoArquivo(LOG_FILE, 2000);
  return FRASES_SEM_VOLTA.some((frase) => fim.includes(frase));
}

// Cancela uma religada agendada. Essencial: se voce abrir o WhatsApp logo
// depois de uma queda, o pedido de desligar precisa cancelar a religada,
// senao o bot voltaria sozinho no meio do seu uso do aplicativo.
function cancelarReligada(motivo) {
  if (!timerReligar) return;
  clearTimeout(timerReligar);
  timerReligar = null;
  log(`religada automatica cancelada (${motivo})`);
}

function agendarReligada(esperaMs, motivo) {
  clearTimeout(timerReligar);

  timerReligar = setTimeout(async () => {
    timerReligar = null;

    if (botEstaVivo() || estado === "parando" || estado === "iniciando") return;

    // A intencao tem a ultima palavra: se ela desligou nesses 15s (ou 5min), a
    // religada nao acontece.
    if (!lerIntencao().ligada) {
      log("religada cancelada: a intencao diz que a escuta deve ficar desligada");
      return;
    }

    const r = await ligarBot(`religada automatica (${motivo})`);
    log(`religada automatica: ${r.mensagem}`);

    // De proposito sem aviso aqui: se falhou, o reconcilio da intencao continua
    // tentando de 2 em 2 minutos e e ele que avisa, sem duplicar mensagem.
  }, esperaMs);
}

// PARAR de religar e uma decisao seria: fica gravada no disco (para o vigia nao
// desfazer) e sai com prioridade maxima e passo a passo.
async function pararDeReligar(tipo, code, signal) {
  const passos =
    tipo === "sem_volta"
      ? [
          "1. A escuta perdeu a sessao do WhatsApp. Religar nao resolve.",
          "2. Feche qualquer WhatsApp Web e WhatsApp Desktop aberto neste computador.",
          "3. Me chame no chat e diga: a escuta perdeu a sessao.",
          "4. Eu subo a escuta com a tela aberta, o QR aparece, e voce escaneia no celular em Aparelhos conectados.",
          "NAO apague a pasta auth por conta propria: e ela que guarda a sessao.",
        ]
      : [
          "1. Nao ha nada para voce fazer agora, e nao adianta ligar de novo.",
          "2. Me chame no chat e diga: a escuta parou por erro de ambiente.",
          `3. O codigo de saida foi ${code}${signal ? ` (sinal ${signal})` : ""}.`,
        ];

  gravarIntencao({
    ligada: false,
    bloqueada: true,
    motivo: tipo === "sem_volta" ? "sessao_invalida" : "ambiente_quebrado",
    codigo: code,
    origem: "supervisor: parei de religar",
  });

  log(`PAREI DE RELIGAR (${tipo}, codigo ${code}); intencao bloqueada`);

  await notificar(
    tipo === "sem_volta"
      ? "A ESCUTA PERDEU A SESSAO DO WHATSAPP"
      : "A ESCUTA NAO CONSEGUE SUBIR",
    `Parei de religar de proposito, porque religar nao resolve este caso.\n\n${passos.join("\n")}\n\nEnquanto isso: nada e enviado e nada e recebido pelo sistema. As mensagens continuam chegando no seu celular normalmente.`,
    { prioridade: 5, tags: "rotating_light" },
  );
}

async function religarAposQueda(code, signal) {
  let tipo = classificarSaida(code, signal);

  // Ponte enquanto o bot ainda sai com 1 para tudo.
  if (
    (tipo === "desconhecida" || tipo === "passageira") &&
    pistaDeSessaoMortaNoLog()
  ) {
    log(`saida ${code} reclassificada como sem volta (pista no fim do bot.log)`);
    tipo = "sem_volta";
  }

  if (tipo === "sem_volta") {
    await pararDeReligar("sem_volta", code, signal);
    return;
  }

  // Encerrou direito sem ninguem pedir: nao e queda, nao entra na escada. O
  // reconcilio da intencao sobe de novo na proxima checagem de minuto.
  if (tipo === "limpa") {
    log("bot encerrou limpo (codigo 0) sem pedido de parada; a intencao decide");
    return;
  }

  // Morte de fora: desligamento ou logoff do Windows, taskkill, antivirus. Nao
  // e defeito da escuta, entao NAO gasta a escada de espera e volta rapido. Se
  // a maquina inteira esta caindo, este aviso nem sai, e quem resolve e a
  // intencao no disco mais a tarefa do Windows (item 1.9).
  if (tipo === "do_windows") {
    log(`bot encerrado por fora (codigo ${code}, sinal ${signal}); religando em 5s`);

    await notificar(
      "A escuta foi encerrada por fora",
      `Alguem ou o proprio Windows encerrou a escuta (codigo ${code}). Esse e o codigo que aparece quando o computador desliga ou a sessao e deslogada. Vou subir de novo em 5 segundos.`,
      { prioridade: 3, tags: "warning" },
    );

    agendarReligada(ESPERA_QUEDA_DO_WINDOWS_MS, `saida do Windows ${code}`);
    return;
  }

  const agoraMs = Date.now();
  quedasRecentes = quedasRecentes.filter((t) => agoraMs - t < JANELA_RELIGADAS_MS);
  quedasRecentes.push(agoraMs);

  if (tipo === "ambiente" && quedasRecentes.length > MAX_QUEDAS_DE_AMBIENTE) {
    await pararDeReligar("ambiente", code, signal);
    return;
  }

  const espera =
    tipo === "ambiente"
      ? ESPERA_AMBIENTE_MS
      : esperaDaProximaReligada(quedasRecentes.length);

  log(
    `bot caiu (codigo ${code}, ${tipo}, ${quedasRecentes.length}a em 30min); religando em ${espera / 1000}s`,
  );

  // Ela ja foi queimada por 26 reinicios em um dia: um aviso a cada 30 minutos
  // no maximo, sempre com a contagem, em vez de um aviso por queda.
  if (
    quedasRecentes.length > 1 &&
    agoraMs - ultimoAvisoDeQuedaEm > INTERVALO_MINIMO_AVISO_QUEDA_MS
  ) {
    ultimoAvisoDeQuedaEm = agoraMs;

    await notificar(
      "A escuta esta caindo e voltando",
      `Foram ${quedasRecentes.length} quedas em 30 minutos (ultimo codigo ${code}). Estou religando com espera crescente e nao vou desistir. O que chegar continua sendo registrado.`,
      { prioridade: 4, tags: "warning" },
    );
  }

  agendarReligada(espera, `queda ${tipo} (codigo ${code})`);
}

function cancelarPerguntaReligar() {
  if (timerPerguntaReligar) {
    clearTimeout(timerPerguntaReligar);
    timerPerguntaReligar = null;
  }
  aguardandoConfirmacaoReligar = false;
}

function agendarPerguntaReligar() {
  cancelarPerguntaReligar();

  if (!NTFY_TOPIC || PERGUNTAR_RELIGAR_MINUTOS <= 0) return;

  log(`vou perguntar sobre religar em ${PERGUNTAR_RELIGAR_MINUTOS}min`);

  timerPerguntaReligar = setTimeout(
    () => {
      timerPerguntaReligar = null;

      if (botEstaVivo()) return;

      aguardandoConfirmacaoReligar = true;
      notificar(
        "Ligar o bot de novo?",
        `O bot esta desligado ha ${PERGUNTAR_RELIGAR_MINUTOS} minutos. Quer que eu ligue?`,
        { prioridade: "default", tags: "question", acoes: acaoLigarBot() },
      );
    },
    PERGUNTAR_RELIGAR_MINUTOS * 60 * 1000,
  );
}

// ============================================================
// MOTOR (pipeline de 2 em 2 horas, 9h as 17h, desde 25/11/2026)
// ============================================================

const DW_DIR = process.env.DW_PROJECT_DIR || "";
const MOTOR_HORARIOS = String(process.env.MOTOR_HORARIOS || "")
  .split(",")
  .map((h) => h.trim())
  .filter(Boolean);
// Enfileirar automaticamente significa mandar mensagem de verdade assim que
// o bot estiver ligado. Por isso o padrao e NAO enfileirar: o motor atualiza
// os dados e te manda o resumo, e voce decide o que entra na fila.
const MOTOR_ENFILEIRAR = String(process.env.MOTOR_ENFILEIRAR || "")
  .split(",")
  .map((c) => c.trim())
  .filter(Boolean);

let motorRodando = false;
let ultimaRodadaMotor = null;

function pythonDoProjeto() {
  return path.join(DW_DIR, ".venv", "Scripts", "python.exe");
}

// PYTHONIOENCODING e obrigatorio: sem ele o Python usa a codificacao antiga
// do Windows e quebra ao escrever "→" (que aparece no proprio pipeline)
// quando a saida e capturada por outro programa, como aqui.
function rodarComando(executavel, args, cwd) {
  return new Promise((resolve) => {
    let saida = "";

    const proc = spawn(executavel, args, {
      cwd,
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
    });

    proc.stdout.on("data", (d) => (saida += d.toString()));
    proc.stderr.on("data", (d) => (saida += d.toString()));

    proc.on("error", (erro) => {
      resolve({ ok: false, saida: `falha ao executar: ${erro?.message || erro}` });
    });

    proc.on("close", (code) => {
      resolve({ ok: code === 0, code, saida });
    });
  });
}

async function bancoEstaLivre() {
  const script =
    "import duckdb,os,sys;" +
    "p=os.environ['DW_PATH'];" +
    "c=duckdb.connect(p);c.close();print('livre')";

  const r = await rodarComando(pythonDoProjeto(), ["-c", script], DW_DIR);
  return r.ok;
}

async function rodarMotor(origem) {
  if (motorRodando) {
    return { ok: false, mensagem: "O motor ja esta rodando." };
  }

  if (!DW_DIR || !fs.existsSync(pythonDoProjeto())) {
    return {
      ok: false,
      mensagem:
        "DW_PROJECT_DIR nao configurado (ou o .venv nao existe). Nao sei onde rodar o pipeline.",
    };
  }

  motorRodando = true;
  const inicio = Date.now();
  const passos = [];
  const botEstavaLigado = botEstaVivo();

  log(`motor: iniciando (pedido por: ${origem})`);

  try {
    // 1. O bot segura o banco. Sem desligar, o pipeline nem abre o arquivo.
    if (botEstavaLigado) {
      log("motor: desligando o bot para liberar o banco");
      // A escuta cai aqui por necessidade tecnica (o banco tem lock exclusivo),
      // nao por decisao dela: a intencao continua dizendo "ligada".
      const parada = await desligarBot("motor", { manterIntencao: true });
      passos.push(`bot desligado: ${parada.mensagem}`);

      if (!parada.ok) {
        throw new Error(
          "nao consegui desligar o bot; nao vou rodar o pipeline com o banco travado",
        );
      }
    } else {
      passos.push("bot ja estava desligado");
    }

    // 2. Conferir mesmo assim: se sobrou algum processo segurando o arquivo,
    // e melhor parar aqui do que quebrar no meio do pipeline.
    if (!(await bancoEstaLivre())) {
      throw new Error(
        "o banco continua em uso por outro processo; pipeline nao executado",
      );
    }

    // 3. Pipeline, na ordem combinada.
    //
    // ATENCAO ao --no-populate no gold: sem ele, o gold materializa TODOS os
    // candidatos elegiveis na fila oficial. Com o bot sempre ligado, isso
    // significaria centenas de mensagens saindo sozinhas, sem ninguem
    // revisar. Aqui o motor so atualiza os dados; quem autoriza envio e voce.
    const etapas = [
      ["reconcile", ["-m", "pipeline", "reconcile"]],
      ["extract", ["-m", "pipeline", "extract"]],
      ["transform", ["-m", "pipeline", "transform"]],
      ["gold", ["-m", "pipeline", "gold", "--no-populate"]],
    ];

    for (const [etapa, args] of etapas) {
      log(`motor: rodando ${etapa}`);
      const r = await rodarComando(pythonDoProjeto(), args, DW_DIR);

      if (!r.ok) {
        const ultimaLinha = String(r.saida || "")
          .trim()
          .split("\n")
          .slice(-3)
          .join(" | ");
        throw new Error(`${etapa} falhou: ${ultimaLinha}`);
      }

      passos.push(`${etapa}: ok`);
    }

    // 4. Enfileirar campanhas, se voce tiver configurado. Vazio por padrao.
    // low_user_feedback nunca entra aqui: e sempre revisado por voce.
    for (const campanha of MOTOR_ENFILEIRAR) {
      if (campanha.includes("low_user_feedback")) {
        passos.push(`${campanha}: IGNORADA (low feedback e sempre manual)`);
        continue;
      }

      log(`motor: enfileirando ${campanha}`);
      const r = await rodarComando(
        process.execPath,
        [path.join(DW_DIR, "tools", "insert_pending_campaign_from_view.js"), campanha],
        DW_DIR,
      );

      passos.push(`${campanha}: ${r.ok ? "enfileirada" : "FALHOU"}`);
    }

    const resumo = await resumoDaFila();
    const minutos = ((Date.now() - inicio) / 60000).toFixed(1);

    // Um passo que falhou aqui nao derruba a rodada inteira, mas nao pode sair
    // debaixo de um titulo de sucesso: o "FALHOU" ficava escondido no meio da
    // lista de passos e o aviso no celular dizia, mesmo assim, "Motor rodou".
    const passosQueFalharam = passos.filter((linha) =>
      String(linha).includes("FALHOU"),
    );

    ultimaRodadaMotor = {
      quando: agora(),
      ok: passosQueFalharam.length === 0,
      passos,
    };

    await notificar(
      passosQueFalharam.length
        ? `Motor rodou, mas ${passosQueFalharam.length} passo(s) falharam`
        : "Motor rodou",
      `Atualizei os dados em ${minutos} min.\n\n${resumo}\n\n${passos.join("\n")}`,
      passosQueFalharam.length
        ? { prioridade: 4, tags: "warning" }
        : { tags: "gear" },
    );

    return {
      ok: passosQueFalharam.length === 0,
      mensagem: passosQueFalharam.length
        ? `Motor terminou com ${passosQueFalharam.length} passo(s) falhando: ${passosQueFalharam.join("; ")}`
        : "Motor concluido.",
      passos,
      resumo,
    };
  } catch (erro) {
    const msg = erro?.message || String(erro);
    log(`motor: FALHOU - ${msg}`);
    ultimaRodadaMotor = { quando: agora(), ok: false, erro: msg, passos };

    await notificar("Motor falhou", `${msg}\n\n${passos.join("\n")}`, {
      prioridade: 4,
      tags: "warning",
    });

    return { ok: false, mensagem: msg, passos };
  } finally {
    motorRodando = false;

    // 5. Devolver o bot ao estado em que estava. Se estava ligado, religa.
    //
    // Com a intencao no disco aparece um caso novo: ela pediu para desligar no
    // meio da rodada. Antes o motor religava por cima do pedido dela, porque so
    // olhava o estado de antes. Agora a ultima palavra e a dela.
    const intencaoAoFim = lerIntencao();

    if (botEstavaLigado && !botEstaVivo() && !intencaoAoFim.ligada) {
      log("motor: nao religo, voce pediu para desligar durante a rodada");
    } else if (botEstavaLigado && !botEstaVivo()) {
      log("motor: religando o bot");
      const r = await ligarBot("motor");
      log(`motor: ${r.mensagem}`);

      if (!r.ok) {
        await notificar(
          "Nao consegui religar o bot",
          `O motor terminou mas o bot nao voltou: ${r.mensagem}`,
          { prioridade: 5, tags: "rotating_light" },
        );
      }
    }
  }
}

// Limite de destinatarios listados no aviso. Sem isso, uma fila grande
// viraria uma notificacao gigante e ilegivel no celular.
const MAX_NA_NOTIFICACAO = 15;

async function resumoDaFila() {
  const script = [
    "import duckdb,os,re",
    "c=duckdb.connect(os.environ['DW_PATH'],read_only=True)",
    "f=c.execute(\"SELECT status,count(*) FROM gold.whatsapp_message_queue GROUP BY 1 ORDER BY 1\").fetchall()",
    "print('FILA OFICIAL: ' + ', '.join(f'{a}={b}' for a,b in f))",
    "pc=c.execute(\"SELECT campaign_id,priority,count(*) FROM gold.whatsapp_message_queue WHERE status='pending' GROUP BY 1,2 ORDER BY 2\").fetchall()",
    "print('')",
    "if pc:",
    "    print('VAI SER ENVIADO (por campanha):')",
    "    [print(f'  {a} (prio {b}): {n}') for a,b,n in pc]",
    "else:",
    "    print('VAI SER ENVIADO: nada na fila')",
    "d=c.execute(\"SELECT campaign_id,phone,replace(message_text,chr(10),' ') FROM gold.whatsapp_message_queue WHERE status='pending' ORDER BY id\").fetchall()",
    "if d:",
    "    print('')",
    "    print('QUEM VAI RECEBER:')",
    `    limite=${MAX_NA_NOTIFICACAO}`,
    "    for i,(camp,tel,txt) in enumerate(d[:limite],1):",
    "        m=re.match(r'\\s*Oi,?\\s+([^,!?]+)', txt)",
    "        nome=m.group(1).strip() if m else '?'",
    "        print(f'  {i}. {nome} - {tel} [{camp}]')",
    "        print(f'     \"{txt[:70].strip()}...\"')",
    "    if len(d)>limite: print(f'  ... e mais {len(d)-limite}')",
    "v=c.execute('SELECT campaign_id,priority,count(*) FROM gold.v_pending_queue GROUP BY 1,2 ORDER BY 2').fetchall()",
    "print('')",
    "print('CANDIDATOS (so entram se voce autorizar):')",
    "[print(f'  {a} (prio {b}): {n}') for a,b,n in v] if v else print('  nenhum')",
    "c.close()",
  ].join("\n");

  const r = await rodarComando(pythonDoProjeto(), ["-c", script], DW_DIR);

  if (r.ok) return String(r.saida).trim();

  // Com o bot ligado o banco fica travado e ninguem mais consegue abrir.
  // Nesse caso usamos o retrato que o proprio bot publica a cada envio.
  return lerEstadoPublicadoPeloBot();
}

// Calculado na hora do uso, e nao no topo do arquivo: PASTA_SUGESTOES so e
// definida mais abaixo, e ler antes daria erro na inicializacao.
function caminhoDoEstado() {
  return (
    process.env.ARQUIVO_ESTADO ||
    path.join(PASTA_SUGESTOES, "..", "estado-fila.json")
  );
}

function lerEstadoPublicadoPeloBot() {
  try {
    const e = JSON.parse(fs.readFileSync(caminhoDoEstado(), "utf8"));
    const quando = new Date(e.atualizado_em);
    const segundos = Math.round((Date.now() - quando.getTime()) / 1000);
    const idade =
      segundos < 90 ? `${segundos}s atras` : `${Math.round(segundos / 60)}min atras`;

    const linhas = [];
    linhas.push(
      "FILA OFICIAL: " +
        (e.fila_oficial || []).map((x) => `${x.status}=${x.qtd}`).join(", "),
    );
    linhas.push("");
    linhas.push("VAI SER ENVIADO (por campanha):");
    if (!(e.pendentes_por_campanha || []).length) {
      linhas.push("  nada na fila");
    } else {
      for (const x of e.pendentes_por_campanha) {
        linhas.push(`  ${x.campaign_id} (prio ${x.priority}): ${x.qtd}`);
      }
    }

    const detalhe = e.pendentes_detalhe || [];
    if (detalhe.length) {
      linhas.push("");
      linhas.push("QUEM VAI RECEBER:");

      detalhe.slice(0, MAX_NA_NOTIFICACAO).forEach((x, i) => {
        const m = String(x.inicio || "").match(/^\s*Oi,?\s+([^,!?]+)/);
        const nome = m ? m[1].trim() : "?";
        linhas.push(`  ${i + 1}. ${nome} - ${x.phone} [${x.campaign_id}]`);
        linhas.push(`     "${String(x.inicio || "").trim()}..."`);
      });

      if (detalhe.length > MAX_NA_NOTIFICACAO) {
        linhas.push(`  ... e mais ${detalhe.length - MAX_NA_NOTIFICACAO}`);
      }
    }

    if (e.candidatos?.length) {
      linhas.push("");
      linhas.push("CANDIDATOS (so entram se voce autorizar):");
      for (const x of e.candidatos) {
        linhas.push(`  ${x.campaign_id} (prio ${x.priority}): ${x.qtd}`);
      }
    }

    linhas.push("");
    linhas.push(`(retrato publicado pelo bot ${idade}, porque ele esta usando o banco)`);
    return linhas.join("\n");
  } catch {
    return "(o bot esta usando o banco e ainda nao publicou um retrato da fila)";
  }
}

// ============================================================
// A ESCUTA VIVA, MAS DE ASA QUEBRADA (item 1.7)
// ============================================================
//
// Hoje, quando o reconcile falha, o bot se mata: bot.js:2819 no boot e
// bot.js:3454 depois de processar. O supervisor conta queda e religa; o boot
// roda o MESMO reconcile, que falha de novo. Era um moinho de 5 quedas em
// poucos minutos que terminava em silencio, com a escuta no chao por um
// problema que nao tem nada a ver com receber mensagem.
//
// Com o item 1.7 a escuta fica de pe e para SO de disparar campanha. Para o
// supervisor isso muda o dever: nao existe mais queda para religar, e passa a
// existir um estado novo que ninguem pode deixar passar, "esta recebendo mas
// nao esta enviando". Quem conta isso e o batimento.
//
// O caminho e calculado na hora do uso, e nao aqui: PASTA_SUGESTOES esta no
// .env e so e declarada na linha 1121. Mesmo motivo de caminhoDoEstado().
function caminhoDoBatimento() {
  return (
    process.env.ARQUIVO_BATIMENTO ||
    path.join(PASTA_SUGESTOES, "..", "batimento.json")
  );
}

function lerBatimento() {
  try {
    const b = JSON.parse(fs.readFileSync(caminhoDoBatimento(), "utf8"));
    const quandoMs = Date.parse(b.quando);

    return {
      ...b,
      idadeSegundos: Number.isFinite(quandoMs)
        ? Math.round((Date.now() - quandoMs) / 1000)
        : null,
    };
  } catch {
    return null;
  }
}

const AVISO_DEGRADADO_CADA_MS = 60 * 60 * 1000;
let ultimoAvisoDegradado = 0;
let degradadoDesde = null;

async function conferirModoDegradado() {
  const b = lerBatimento();

  // Batimento velho nao e assunto daqui: escuta morta e o reconcilio da
  // intencao que resolve. Aqui olhamos so escuta VIVA e de asa quebrada.
  if (
    !b ||
    !botEstaVivo() ||
    (b.idadeSegundos !== null && b.idadeSegundos > 180)
  ) {
    return;
  }

  if (b.modo !== "degradado") {
    if (degradadoDesde) {
      log(`escuta saiu do modo degradado (estava assim desde ${degradadoDesde})`);
      degradadoDesde = null;
      ultimoAvisoDegradado = 0;
    }
    return;
  }

  const agoraMs = Date.now();
  const primeiraVez = !degradadoDesde;
  if (primeiraVez) degradadoDesde = b.desde || agora();

  if (!primeiraVez && agoraMs - ultimoAvisoDegradado < AVISO_DEGRADADO_CADA_MS) {
    return;
  }
  ultimoAvisoDegradado = agoraMs;

  await notificar(
    "A escuta esta recebendo, mas nao esta enviando",
    `Ela continua ligada e registrando tudo que chega. O que parou foi o disparo de campanha, por causa de: ${b.motivo || "motivo nao informado"} (desde ${degradadoDesde}).\n\nNada foi perdido e nada saiu duplicado. A proxima rodada do motor (9h, 11h, 13h, 15h ou 17h) roda o reconcile com a escuta desligada e normalmente resolve. Se depois disso continuar assim, me chame no chat.`,
    { prioridade: primeiraVez ? 4 : 3, tags: "warning" },
  );
}

// ============================================================
// LEMBRETE DAS PENDENCIAS (item 2.6)
// ============================================================
//
// Decisao dela em 14/08/2026: "quero ser lembrada de novo, depois de alguns
// minutos, ate que decidir algo", e em 18/08: fica quieto a noite, volta de
// manha, e no fim de semana funciona normal.
//
// O aviso da mensagem em si continua INSTANTANEO (sai na chegada, pelo bot).
// Isto aqui e outra coisa: a cutucada de quem ja foi avisada e ainda nao
// decidiu.
const LEMBRETE_CADA_MS = 30 * 60 * 1000;
const LEMBRETE_HORA_INICIO = 8;
const LEMBRETE_HORA_FIM = 21;

let ultimoLembretePendencia = 0;

function contarPendenciasAbertas() {
  try {
    // Calculado aqui de proposito: PASTA_SUGESTOES e um const declarado bem
    // mais abaixo neste arquivo, e usa-lo antes da declaracao derrubaria o
    // supervisor com ReferenceError na primeira checagem de minuto.
    const pasta =
      process.env.PASTA_SUGESTOES || path.join(BOT_DIR, "sugestoes");

    if (!fs.existsSync(pasta)) return { abertas: 0, maisAntiga: null };

    let abertas = 0;
    let maisAntiga = null;

    for (const nome of fs.readdirSync(pasta)) {
      if (!nome.startsWith("pendencia-") || !nome.endsWith(".json")) continue;

      try {
        const p = JSON.parse(fs.readFileSync(path.join(pasta, nome), "utf8"));
        if (p.status !== "aberta") continue;

        abertas++;
        if (!maisAntiga || p.quando < maisAntiga) maisAntiga = p.quando;
      } catch {}
    }

    return { abertas, maisAntiga };
  } catch {
    return { abertas: 0, maisAntiga: null };
  }
}

async function conferirPendenciasParadas() {
  const hora = new Date().getHours();
  if (hora < LEMBRETE_HORA_INICIO || hora >= LEMBRETE_HORA_FIM) return;

  const { abertas, maisAntiga } = contarPendenciasAbertas();
  if (!abertas) {
    ultimoLembretePendencia = 0;
    return;
  }

  const agoraMs = Date.now();
  if (agoraMs - ultimoLembretePendencia < LEMBRETE_CADA_MS) return;
  ultimoLembretePendencia = agoraMs;

  const espera = maisAntiga
    ? Math.round((agoraMs - Date.parse(maisAntiga)) / 60000)
    : null;

  const quanto =
    espera === null
      ? ""
      : espera < 60
        ? `

A mais antiga esta esperando ha ${espera} minutos.`
        : `

A mais antiga esta esperando ha ${Math.round(espera / 60)} horas.`;

  await notificar(
    abertas === 1 ? "1 mensagem esperando sua decisao" : `${abertas} mensagens esperando sua decisao`,
    `Nada foi respondido ainda, porque nada sai sem voce.${quanto}

Abra a conversa comigo quando puder que eu te mostro todas com o rascunho pronto.`,
    { prioridade: 3, tags: "raising_hand" },
  );
}

// Horarios em que o bot deve subir sozinho (ex.: "09:30").
const LIGAR_BOT_HORARIOS = String(process.env.LIGAR_BOT_HORARIOS || "")
  .split(",")
  .map((h) => h.trim())
  .filter(Boolean);

// ============================================================
// HORARIOS QUE SOBREVIVEM AO PC DORMIR
// ============================================================
//
// A comparacao nao pode ser com o minuto exato. Com a maquina dormindo os
// timers do Node nao correm, entao o minuto 08:00 pode simplesmente nunca
// existir para este processo. Foi o que aconteceu em 06/08/2026: o PC dormiu
// as 22:54, acordou as 10:02, e nesse intervalo o bot passou 19h parado e a
// rodada do motor das 09:00 se perdeu junto, sem nenhum aviso.
//
// A regra passou a ser "ja passou do horario e ainda nao cuidei dele hoje", e
// a marca fica em disco, nao so em memoria: o supervisor reinicia junto com o
// Windows, e uma marca perdida faria ele desfazer o que voce decidiu, por
// exemplo religando um bot que voce desligou de proposito.
const ARQUIVO_MARCA_LIGADA =
  process.env.ARQUIVO_LIGADA_AUTOMATICA ||
  path.join(path.dirname(LOG_FILE), "ultima-ligada-automatica.txt");

const ARQUIVO_MARCA_MOTOR =
  process.env.ARQUIVO_RODADA_MOTOR ||
  path.join(path.dirname(LOG_FILE), "ultima-rodada-motor.txt");

// ============================================================
// INTENCAO: "a escuta DEVERIA estar ligada agora"
// ============================================================
//
// As marcas acima respondem outra pergunta: "eu ja cuidei do horario de hoje?".
// Sao perguntas diferentes, e foi essa confusao que custou 5h30 no dia
// 14/08/2026. As 10:41 o Windows matou o bot e o supervisor junto. Quando o
// supervisor voltou, conferirLigadaAutomatica leu a marca, viu que o horario de
// hoje ja tinha sido cuidado as 08:00 e saiu na linha 981 sem fazer nada. A
// marca estava CERTA. O problema e que ninguem estava perguntando se a escuta
// deveria estar no ar naquele instante.
//
// Fica em BOT_DIR junto de PARAR.flag e PAUSA.flag: e o mesmo tipo de estado
// combinado entre processos, e o vigia externo sabe achar essa pasta.
const ARQUIVO_INTENCAO =
  process.env.ARQUIVO_INTENCAO || path.join(BOT_DIR, "intencao-escuta.json");

// Ausente = ligada. O normal deste sistema e estar no ar (liga as 08h, envia das
// 10h as 19h): na primeira subida com esta versao, "nao sei" tem que virar
// "sobe", e nao "fica no chao".
function lerIntencao() {
  try {
    const i = JSON.parse(fs.readFileSync(ARQUIVO_INTENCAO, "utf8"));
    return {
      ligada: i.ligada !== false,
      bloqueada: Boolean(i.bloqueada),
      motivo: i.motivo || null,
      codigo: i.codigo ?? null,
      origem: i.origem || null,
      quando: i.quando || null,
    };
  } catch {
    return {
      ligada: true,
      bloqueada: false,
      motivo: null,
      codigo: null,
      origem: null,
      quando: null,
    };
  }
}

// Grava .tmp e renomeia, igual a caixa de respostas: o vigia le este arquivo e
// nunca pode pegar ele pela metade.
function gravarIntencao(dados) {
  const conteudo = {
    ligada: Boolean(dados.ligada),
    bloqueada: Boolean(dados.bloqueada),
    motivo: dados.motivo || null,
    codigo: dados.codigo ?? null,
    origem: dados.origem || null,
    quando: agora(),
  };

  try {
    const temporario = `${ARQUIVO_INTENCAO}.tmp`;
    fs.writeFileSync(temporario, JSON.stringify(conteudo, null, 2), "utf8");
    fs.renameSync(temporario, ARQUIVO_INTENCAO);
    log(
      `intencao: escuta ${conteudo.ligada ? "LIGADA" : "desligada"}${conteudo.bloqueada ? " e BLOQUEADA" : ""} (${conteudo.origem})`,
    );
  } catch (erro) {
    // Nao pode derrubar nada: no pior caso perdemos a reconciliacao, que e rede
    // de seguranca, e o supervisor continua se comportando como hoje.
    log(`aviso ao gravar a intencao: ${erro?.message || erro}`);
  }
}

function diaDeHoje(d = new Date()) {
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, "0"),
    String(d.getDate()).padStart(2, "0"),
  ].join("-");
}

// Guardamos so o horario mais recente: como sempre olhamos o horario mais
// tarde que ja venceu, os anteriores do mesmo dia nunca precisam ser lembrados.
function horarioJaCuidadoHoje(arquivo, horario) {
  try {
    const marca = fs.readFileSync(arquivo, "utf8").trim();
    return marca.startsWith(`${diaDeHoje()} ${horario}`);
  } catch {
    return false;
  }
}

function marcarHorarioCuidado(arquivo, horario, detalhe) {
  try {
    fs.writeFileSync(
      arquivo,
      `${diaDeHoje()} ${horario} ${detalhe} em ${agora()}\n`,
      "utf8",
    );
  } catch (erro) {
    log(
      `aviso ao gravar a marca em ${path.basename(arquivo)}: ${erro?.message || erro}`,
    );
  }
}

function minutosDoHorario(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  if (!m) return null;

  const horas = Number(m[1]);
  const minutos = Number(m[2]);
  if (horas > 23 || minutos > 59) return null;

  return horas * 60 + minutos;
}

// O horario mais tarde da lista que ja passou hoje, ou null se nenhum passou.
function horarioJaVencido(horarios, d = new Date()) {
  const agoraEmMinutos = d.getHours() * 60 + d.getMinutes();
  let vencido = null;
  let vencidoEmMinutos = -1;

  for (const hhmm of horarios) {
    const min = minutosDoHorario(hhmm);
    if (min === null) {
      log(`horario invalido ignorado ("${hhmm}")`);
      continue;
    }
    if (min <= agoraEmMinutos && min > vencidoEmMinutos) {
      vencido = hhmm;
      vencidoEmMinutos = min;
    }
  }

  return vencido;
}

// Quantos minutos o horario ja passou. Serve para separar a rodada na hora
// certa (atraso de segundos) da recuperacao de uma que se perdeu.
function atrasoDoHorario(horario, d = new Date()) {
  const min = minutosDoHorario(horario);
  if (min === null) return 0;
  return d.getHours() * 60 + d.getMinutes() - min;
}

// Quantos minutos faltam para o proximo horario da lista ainda hoje, ou null
// se nao houver mais nenhum.
function minutosAteOProximo(horarios, d = new Date()) {
  const agoraEmMinutos = d.getHours() * 60 + d.getMinutes();
  let menor = null;

  for (const hhmm of horarios) {
    const min = minutosDoHorario(hhmm);
    if (min === null) continue;
    if (min > agoraEmMinutos && (menor === null || min - agoraEmMinutos < menor)) {
      menor = min - agoraEmMinutos;
    }
  }

  return menor;
}

async function conferirLigadaAutomatica(gatilho) {
  const horario = horarioJaVencido(LIGAR_BOT_HORARIOS);
  if (!horario) return; // ainda nao deu a hora hoje
  if (horarioJaCuidadoHoje(ARQUIVO_MARCA_LIGADA, horario)) return;

  // Sem marcar: o motor religa o bot no fim, e se ele falhar a proxima
  // checagem ainda tenta.
  if (motorRodando) {
    log(`ligar automatico ${horario}: motor rodando, deixo o motor religar`);
    return;
  }

  // O horario vencido diz "a escuta deve estar no ar a partir de agora", e isso
  // e intencao, nao marca de horario. Gravar nos dois casos (ligada ou nao) e o
  // que faz o horario das 08:00 valer para o dia inteiro em vez de valer so
  // para aquele minuto.
  const intencaoDoHorario = lerIntencao();

  if (!intencaoDoHorario.bloqueada) {
    gravarIntencao({
      ligada: true,
      bloqueada: false,
      origem: `horario ${horario} (${gatilho})`,
    });
  }

  if (botEstaVivo()) {
    marcarHorarioCuidado(ARQUIVO_MARCA_LIGADA, horario, "bot ja estava ligado");
    log(`ligar automatico ${horario}: o bot ja estava ligado`);
    return;
  }

  // Marca antes de ligar: o horario de hoje so pode ser resolvido uma vez.
  // Quem insiste depois disso e o reconcilio da intencao, que nao depende de
  // horario nenhum e por isso cobre a queda do meio da tarde.
  marcarHorarioCuidado(ARQUIVO_MARCA_LIGADA, horario, `ligada automatica (${gatilho})`);
  log(`ligar automatico: subindo o bot (horario ${horario}, ${gatilho})`);

  try {
    const r = await ligarBot(`ligada automatica ${horario}`);

    // So avisa se DER ERRADO. A ligada de manha funcionando e o esperado
    // e nao precisa te interromper - voce pediu so o essencial.
    if (!r.ok) {
      notificar("Nao consegui ligar o bot", r.mensagem, {
        prioridade: 5,
        tags: "rotating_light",
      });
    }
  } catch (erro) {
    log(`ligar automatico falhou: ${erro?.message || erro}`);
  }
}

// ============================================================
// RECONCILIAR A INTENCAO COM A REALIDADE
// ============================================================
//
// Regra de ouro: este reconcilio so LIGA, nunca desliga. Desligar sozinho por
// causa de um arquivo seria inventar um jeito novo de perder mensagem. Quando a
// intencao diz "desligada" e a escuta esta no ar, nao fazemos nada.
const ESPERA_MINIMA_RECONCILIO_MS = 90 * 1000;
let ultimaTentativaReconcilio = 0;
let falhasSeguidasReconcilio = 0;

async function reconciliarIntencao(gatilho) {
  const intencao = lerIntencao();
  if (!intencao.ligada || intencao.bloqueada) return;

  if (botEstaVivo()) {
    falhasSeguidasReconcilio = 0;
    return;
  }

  // Quem esta no comando agora nao pode ser atropelado:
  //   o motor derruba a escuta de proposito e a devolve no fim;
  //   uma religada com espera crescente ja esta marcada;
  //   "parando" e "iniciando" sao transicao, nao ausencia.
  if (motorRodando) return;
  if (timerReligar) return;
  if (estado === "parando" || estado === "iniciando") return;

  // Protecao contra DUAS escutas. O supervisor pode ter sido reiniciado com o
  // bot antigo ainda vivo e orfao segurando o banco: nesse caso botProc e null
  // e "nao esta vivo" e mentira. Quem desmente e o batimento.
  const batimento = lerBatimento();
  if (
    batimento &&
    batimento.conexao !== "encerrado" &&
    batimento.idadeSegundos !== null &&
    batimento.idadeSegundos < 90
  ) {
    log(
      `reconcilio da intencao: existe escuta viva fora do meu controle (PID ${batimento.pid}, batimento de ${batimento.idadeSegundos}s); nao vou subir outra`,
    );
    return;
  }

  const agoraMs = Date.now();
  if (agoraMs - ultimaTentativaReconcilio < ESPERA_MINIMA_RECONCILIO_MS) return;
  ultimaTentativaReconcilio = agoraMs;

  log(`reconcilio da intencao: a escuta deveria estar ligada (${gatilho}); subindo`);
  const r = await ligarBot(`reconcilio da intencao (${gatilho})`);

  if (r.ok) {
    if (falhasSeguidasReconcilio > 0) {
      await notificar(
        "A escuta voltou",
        `Ela estava fora do ar e eu subi de novo. Tentativas antes de conseguir: ${falhasSeguidasReconcilio}.`,
        { prioridade: 3, tags: "arrow_up" },
      );
    }
    falhasSeguidasReconcilio = 0;
    return;
  }

  falhasSeguidasReconcilio++;
  log(
    `reconcilio da intencao falhou (${falhasSeguidasReconcilio}a vez): ${r.mensagem}`,
  );

  // Avisar sem virar barulho: ela ja foi queimada por 26 reinicios em um dia.
  // Um aviso na primeira falha, outro na quinta, outro na quinquagesima.
  if ([1, 5, 50].includes(falhasSeguidasReconcilio)) {
    await notificar(
      "Nao estou conseguindo subir a escuta",
      `Tentei ${falhasSeguidasReconcilio} vez(es) e nao consegui: ${r.mensagem}\n\nVou continuar tentando a cada 2 minutos, sem desistir. Enquanto isso nada e recebido e nada e enviado.`,
      {
        prioridade: falhasSeguidasReconcilio >= 5 ? 5 : 4,
        tags: "rotating_light",
      },
    );
  }
}

function agendarLigarBot() {
  // ATENCAO ao "return" que estava aqui: com LIGAR_BOT_HORARIOS vazio, a
  // checagem por minuto nem era criada. A partir da Fase 1 essa checagem e o
  // unico batimento do proprio supervisor (reconcilio da intencao, pausa
  // esquecida, escuta degradada), entao ela nao pode mais depender de horario.
  if (!LIGAR_BOT_HORARIOS.length) {
    log("ligar automatico: nenhum horario configurado (a checagem de minuto continua)");
  } else {
    log(`ligar automatico: horarios -> ${LIGAR_BOT_HORARIOS.join(", ")}`);
  }

  // A comparacao e "ja passou do horario e ainda nao liguei hoje", e nao o
  // minuto exato. Com o PC dormindo ou desligado os timers do Node nao correm,
  // entao o minuto 08:00 pode simplesmente nunca existir para este processo.
  // Foi o que aconteceu em 06/08/2026: o PC dormiu 22:54, acordou 10:02 e o
  // bot ficou parado 19h sem ninguem perceber.
  //
  // Checagem por minuto (e nao um timer longo) para sobreviver a suspensao do
  // computador e a mudanca de horario. A primeira roda ja na subida do
  // supervisor: um boot depois das 08:00 tem que ligar o bot na hora, e nao
  // esperar o dia seguinte.
  // Ordem de proposito: primeiro levantar a escuta, que e o que ela sente,
  // depois o horario da manha, depois os avisos. Cada passo tem o try dele: um
  // aviso que falha nao pode impedir a escuta de subir.
  let checagemEmAndamento = false;

  const conferir = async (gatilho) => {
    if (checagemEmAndamento) return;
    checagemEmAndamento = true;

    const passos = [
      ["reconcilio da intencao", () => reconciliarIntencao(gatilho)],
      ["ligada automatica", () => conferirLigadaAutomatica(gatilho)],
      ["pausa esquecida", () => conferirPausaEsquecida()],
      ["escuta degradada", () => conferirModoDegradado()],
      // Drena o que nao conseguiu sair antes. Sem isto o modulo grava e
      // ninguem tenta de novo: o aviso ficaria no disco para sempre.
      ["pendencias paradas", () => conferirPendenciasParadas()],
      ["fila de avisos", async () => {
        const sairam = await filaDeAvisos.drenar();
        if (sairam > 0) log(`fila de avisos: ${sairam} aviso(s) atrasado(s) sairam agora`);
      }],
    ];

    try {
      for (const [nome, executar] of passos) {
        try {
          await executar();
        } catch (erro) {
          log(`checagem de minuto: ${nome} falhou - ${erro?.message || erro}`);
        }
      }
    } finally {
      checagemEmAndamento = false;
    }
  };

  // A primeira roda na subida do supervisor de proposito: um supervisor que
  // volta as 16:08 com a intencao dizendo "ligada" tem que subir a escuta NA
  // HORA, e nao esperar o dia seguinte. Era isso que faltava em 14/08.
  conferir("supervisor subiu");
  setInterval(() => conferir("checagem de minuto"), 60000);
}

// Rodada perdida colada na proxima nao compensa: o motor derruba o bot, abre
// o banco e te manda um resumo. Fazer isso duas vezes com poucos minutos de
// diferenca so gera barulho, entao a perdida cede o lugar para a proxima.
const MOTOR_PULA_SE_PROXIMA_EM_MINUTOS = 60;

// Atraso de ate 2 minutos ainda conta como "na hora": e a folga da checagem
// por minuto. Acima disso e recuperacao de uma rodada que se perdeu.
const MOTOR_ATRASO_TOLERADO_MINUTOS = 2;

async function conferirMotor(gatilho) {
  const horario = horarioJaVencido(MOTOR_HORARIOS);
  if (!horario) return; // ainda nao deu a hora hoje
  if (horarioJaCuidadoHoje(ARQUIVO_MARCA_MOTOR, horario)) return;
  if (motorRodando) return;

  const atraso = atrasoDoHorario(horario);
  const ehRecuperacao = atraso > MOTOR_ATRASO_TOLERADO_MINUTOS;

  if (ehRecuperacao) {
    const proxima = minutosAteOProximo(MOTOR_HORARIOS);

    if (proxima !== null && proxima <= MOTOR_PULA_SE_PROXIMA_EM_MINUTOS) {
      marcarHorarioCuidado(
        ARQUIVO_MARCA_MOTOR,
        horario,
        `pulada, a proxima era em ${proxima}min`,
      );
      log(
        `motor: pulo a rodada de ${horario} (perdida ha ${atraso}min), a proxima e em ${proxima}min`,
      );
      return;
    }
  }

  // Marca antes de rodar: se o motor falhar no meio, nao queremos que a
  // checagem do minuto seguinte tente de novo em loop. A falha ja te avisa
  // por conta propria.
  marcarHorarioCuidado(ARQUIVO_MARCA_MOTOR, horario, `rodada (${gatilho})`);

  const origem = ehRecuperacao
    ? `recuperando a rodada de ${horario} (perdida ha ${atraso}min)`
    : `agendado ${horario}`;

  log(`motor: disparando pelo horario ${horario} (${gatilho})`);
  await rodarMotor(origem);
}

function agendarMotor() {
  if (!MOTOR_HORARIOS.length) {
    log("motor: nenhum horario configurado (MOTOR_HORARIOS vazio)");
    return;
  }

  log(`motor: horarios configurados -> ${MOTOR_HORARIOS.join(", ")}`);

  // Checagem por minuto em vez de um timer longo: sobrevive a mudanca de
  // horario, horario de verao e ao computador voltar de suspensao.
  //
  // De proposito NAO conferimos na subida do supervisor, ao contrario da
  // ligada do bot: assim o bot sobe primeiro e o motor o encontra ligado,
  // devolvendo-o ligado no fim. Custa no maximo um minuto de espera.
  setInterval(() => {
    conferirMotor("checagem de minuto").catch((erro) =>
      log(`motor: erro inesperado - ${erro?.message || erro}`),
    );
  }, 60000);
}

// ============================================================
// APROVAR RESPOSTAS
// ============================================================
//
// Nao da para escrever no bot_feedback.duckdb daqui: enquanto o bot roda,
// ele e o dono exclusivo do arquivo. Entao a conversa e por pasta:
//   sugestoes/ -> o bot deixa o que reconheceu e esta esperando seu aval
//   respostas/ -> deixamos aqui o que voce aprovou; o bot le e envia
//
const PASTA_SUGESTOES =
  process.env.PASTA_SUGESTOES || path.join(BOT_DIR, "sugestoes");
const PASTA_RESPOSTAS =
  process.env.PASTA_RESPOSTAS || path.join(BOT_DIR, "respostas");

function garantirPasta(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (erro) {
    log(`aviso ao criar ${dir}: ${erro?.message || erro}`);
  }
}

// Mesma regra do bot: o WhatsApp brasileiro aqui e 55 + DDD + 9 digitos.
// A mesma regra do bot (telefone.js): numero do Brasil ou de fora, com "+" e
// codigo do pais. Antes daqui so passava DDD + 9 digitos, e resposta para a
// Livia, da Argentina, era recusada.
function numeroValido(telefone) {
  return normalizarNumero(telefone) !== null;
}

function listarSugestoes() {
  garantirPasta(PASTA_SUGESTOES);

  let arquivos = [];
  try {
    arquivos = fs
      .readdirSync(PASTA_SUGESTOES)
      .filter((n) => n.toLowerCase().endsWith(".json"));
  } catch (erro) {
    log(`aviso ao listar sugestoes: ${erro?.message || erro}`);
    return [];
  }

  const itens = [];
  for (const arquivo of arquivos) {
    try {
      itens.push(
        JSON.parse(fs.readFileSync(path.join(PASTA_SUGESTOES, arquivo), "utf8")),
      );
    } catch {
      // arquivo pela metade ou corrompido: ignora nesta listagem
    }
  }

  return itens.sort((a, b) => String(a.quando).localeCompare(String(b.quando)));
}

// Grava .tmp e renomeia, para o bot nunca ler um arquivo pela metade.
function enviarParaCaixaDeRespostas(pedido) {
  garantirPasta(PASTA_RESPOSTAS);

  const nome = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const destino = path.join(PASTA_RESPOSTAS, `${nome}.json`);
  const temporario = `${destino}.tmp`;

  fs.writeFileSync(temporario, JSON.stringify(pedido, null, 2), "utf8");
  fs.renameSync(temporario, destino);

  return nome;
}

function aprovarSugestao(id, textoAlternativo) {
  const arquivo = path.join(PASTA_SUGESTOES, `${String(id).replace(/[^\w.-]/g, "")}.json`);

  if (!fs.existsSync(arquivo)) {
    return { ok: false, mensagem: "Nao encontrei essa sugestao (talvez ja tenha sido tratada)." };
  }

  let sugestao;
  try {
    sugestao = JSON.parse(fs.readFileSync(arquivo, "utf8"));
  } catch (erro) {
    return { ok: false, mensagem: `Sugestao ilegivel: ${erro?.message || erro}` };
  }

  const texto = String(textoAlternativo || sugestao.sugestao || "").trim();
  if (!texto) {
    return { ok: false, mensagem: "Sugestao sem texto para enviar." };
  }

  // O id vai DENTRO do pedido e deriva da sugestao. Assim, aprovar duas
  // vezes (ou o arquivo ser duplicado pela sincronizacao) continua sendo o
  // mesmo id, e a pessoa recebe uma mensagem so.
  enviarParaCaixaDeRespostas({
    id: `aprovada-${sugestao.id}`,
    telefone: sugestao.telefone,
    jid: sugestao.jid,
    texto,
    origem: `aprovada:${sugestao.regra || "manual"}`,
  });

  try {
    fs.unlinkSync(arquivo);
  } catch (erro) {
    log(`aviso ao remover sugestao aprovada: ${erro?.message || erro}`);
    return {
      ok: false,
      mensagem:
        "Aprovei e a resposta vai sair, mas nao consegui tirar a sugestao da lista. Ela pode aparecer de novo: NAO aprove uma segunda vez.",
    };
  }

  const aviso = botEstaVivo()
    ? "O bot vai enviar em instantes."
    : "O bot esta desligado: vai enviar assim que voce ligar.";

  return { ok: true, mensagem: `Resposta aprovada. ${aviso}` };
}

// Fecha uma pendencia ou uma sugestao de regra SEM responder nada.
//
// Ate 20/08/2026 esta funcao so sabia do formato antigo (<id>.json, a sugestao
// de regra). As pendencias, que sao o que chega hoje, moram em
// "pendencia-<id>.json", entao NAO HAVIA COMO FECHAR NENHUMA: o comando sempre
// respondia "nao encontrei". Descoberto quando uma conta comercial respondeu a
// campanha com o atendimento automatico dela e as duas mensagens ficaram
// cobrando decisao a cada 30 minutos, sem jeito de tirar da frente.
//
// Pendencia nao e apagada, e MARCADA: some do painel e para de cobrar, mas o
// registro de que chegou e de que voce decidiu nao responder continua ali.
function descartarSugestao(id, motivo) {
  const limpo = String(id).replace(/[^\w.-]/g, "");
  const pendencia = path.join(PASTA_SUGESTOES, `pendencia-${limpo}.json`);
  const sugestao = path.join(PASTA_SUGESTOES, `${limpo}.json`);

  if (fs.existsSync(pendencia)) {
    try {
      const dados = JSON.parse(fs.readFileSync(pendencia, "utf8"));
      dados.status = "descartada";
      dados.descartadaEm = agora();
      dados.motivoDescarte = motivo || "fechada sem resposta";
      // Escreve em temporario e renomeia: o bot le esta pasta o tempo todo, e
      // um arquivo pela metade viraria pendencia ilegivel.
      const temporario = `${pendencia}.tmp`;
      fs.writeFileSync(temporario, JSON.stringify(dados, null, 2), "utf8");
      fs.renameSync(temporario, pendencia);
      return { ok: true, mensagem: "Pendencia fechada. Nada foi enviado." };
    } catch (erro) {
      return { ok: false, mensagem: `Falha ao fechar: ${erro?.message || erro}` };
    }
  }

  if (!fs.existsSync(sugestao)) {
    return { ok: false, mensagem: "Nao encontrei essa pendencia." };
  }

  try {
    fs.unlinkSync(sugestao);
    return { ok: true, mensagem: "Sugestao descartada. Nada foi enviado." };
  } catch (erro) {
    return { ok: false, mensagem: `Falha ao descartar: ${erro?.message || erro}` };
  }
}

async function lerCorpoJson(req) {
  return new Promise((resolve) => {
    let dados = "";
    let tamanho = 0;

    req.on("data", (parte) => {
      tamanho += parte.length;
      if (tamanho > 100000) {
        req.destroy();
        resolve(null);
        return;
      }
      dados += parte;
    });

    req.on("end", () => {
      if (!dados.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(dados));
      } catch {
        resolve(null);
      }
    });

    req.on("error", () => resolve(null));
  });
}

// ============================================================
// SERVIDOR HTTP
// ============================================================

function tokenValido(req, url) {
  if (!TOKEN) return false;

  const header = req.headers["x-token"];
  if (header && header === TOKEN) return true;

  const auth = req.headers["authorization"];
  if (auth && auth === `Bearer ${TOKEN}`) return true;

  // Aceito na query so para facilitar o atalho do iPhone.
  return url.searchParams.get("token") === TOKEN;
}

function responder(res, status, dados) {
  const corpo = JSON.stringify(dados, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(corpo);
}

// ============================================================
// PAUSAR / RETOMAR ENVIOS
// ============================================================
//
// Diferente de desligar: o bot continua ligado e ouvindo, so nao dispara.
// Serve para quando a Luana esta usando o WhatsApp no celular.
const PAUSA_FILE = process.env.PAUSA_FILE || path.join(BOT_DIR, "PAUSA.flag");

function enviosPausados() {
  try {
    return fs.existsSync(PAUSA_FILE);
  } catch {
    return false;
  }
}

// RESPOSTA A PERGUNTA DO ITEM 1.5: sim, a hora ja e gravada dentro do arquivo,
// desde sempre, em pausarEnvios: "pausado por <origem> em <ISO>". Nao precisa de
// arquivo novo nem de formato novo, basta ler o que ja esta la. A data de
// modificacao e o plano B, para uma pausa criada a mao.
//
// Marcos escalonados de proposito: 30 minutos pega a pausa esquecida, e 2h e 6h
// insistem sem transformar um dia de WhatsApp aberto em 12 avisos iguais.
const PAUSA_AVISO_MARCOS_MINUTOS = String(
  process.env.PAUSA_AVISO_MARCOS || "30,120,360",
)
  .split(",")
  .map((n) => Number(String(n).trim()))
  .filter((n) => Number.isFinite(n) && n > 0)
  .sort((a, b) => a - b);

function lerPausa() {
  let bruto;
  try {
    bruto = fs.readFileSync(PAUSA_FILE, "utf8");
  } catch {
    return { pausado: false, desde: null, origem: null, minutos: 0 };
  }

  const m = /em (\d{4}-\d{2}-\d{2}T[\d:.]+Z)/.exec(bruto);
  let desdeMs = m ? Date.parse(m[1]) : NaN;

  if (!Number.isFinite(desdeMs)) {
    try {
      desdeMs = fs.statSync(PAUSA_FILE).mtimeMs;
    } catch {
      desdeMs = Date.now();
    }
  }

  const origem =
    (/pausado por ([^\n]*?) em /.exec(bruto) || [])[1] || "origem nao registrada";

  return {
    pausado: true,
    desde: new Date(desdeMs).toISOString(),
    origem,
    minutos: Math.floor((Date.now() - desdeMs) / 60000),
  };
}

// Guardado por instancia de pausa (a hora do "desde"), e nao num booleano: uma
// pausa nova precisa re-armar os avisos.
let marcosDePausaAvisados = { desde: null, avisados: [] };

async function conferirPausaEsquecida() {
  const pausa = lerPausa();

  if (!pausa.pausado) {
    marcosDePausaAvisados = { desde: null, avisados: [] };
    return;
  }

  if (marcosDePausaAvisados.desde !== pausa.desde) {
    marcosDePausaAvisados = { desde: pausa.desde, avisados: [] };
  }

  const vencidos = PAUSA_AVISO_MARCOS_MINUTOS.filter(
    (marco) =>
      pausa.minutos >= marco && !marcosDePausaAvisados.avisados.includes(marco),
  );
  if (!vencidos.length) return;

  const marco = vencidos[vencidos.length - 1];
  marcosDePausaAvisados.avisados.push(...vencidos);

  const quanto =
    marco < 60 ? `${marco} minutos` : `${Math.round(marco / 60)} horas`;

  await notificar(
    "Os envios continuam pausados",
    `Faz ${quanto} que os envios estao pausados (a pausa veio de: ${pausa.origem}).\n\n` +
      (botEstaVivo()
        ? "A escuta esta ligada e recebendo normalmente. So os envios estao parados: nenhuma campanha e nenhuma resposta aprovada sai enquanto isso."
        : "E a escuta tambem esta desligada agora.") +
      "\n\nSe voce nao esta mais no WhatsApp, libere com o atalho Retomar.",
    {
      prioridade: 4,
      tags: "pause_button",
      acoes: acaoNtfy("Liberar envios", "/retomar"),
    },
  );
}

// A retomada nao e imediata: esperamos alguns segundos antes de liberar de
// verdade. Motivo: o gatilho "app fechado" do iPhone dispara tambem quando o
// WhatsApp so sai da frente por um instante (camera, galeria, link, tela
// bloqueando). Sem essa espera, o bot voltava a enviar com a Luana ainda
// dentro do aplicativo. Qualquer pausa que chegue no meio CANCELA a liberacao.
const RETOMAR_APOS_MS = numeroConfig("RETOMAR_APOS_SEGUNDOS", 10) * 1000;
let timerRetomar = null;

function cancelarRetomadaAgendada(motivo) {
  if (!timerRetomar) return;
  clearTimeout(timerRetomar);
  timerRetomar = null;
  log(`retomada agendada cancelada (${motivo})`);
}

function pausarEnvios(origem) {
  // Sempre cancelar primeiro: se voce voltou ao WhatsApp, a liberacao que
  // estava marcada nao pode acontecer.
  cancelarRetomadaAgendada(`pausa pedida por ${origem}`);

  if (enviosPausados()) {
    return { ok: true, mensagem: "Os envios ja estavam pausados." };
  }

  try {
    fs.writeFileSync(PAUSA_FILE, `pausado por ${origem} em ${agora()}\n`);
    log(`envios pausados (${origem})`);
    return {
      ok: true,
      mensagem: botEstaVivo()
        ? "Envios pausados. O bot continua ligado e recebendo mensagens."
        : "Envios pausados. (O bot esta desligado no momento.)",
    };
  } catch (erro) {
    return { ok: false, mensagem: `Nao consegui pausar: ${erro?.message || erro}` };
  }
}

function retomarEnvios(origem) {
  if (!enviosPausados()) {
    return { ok: true, mensagem: "Os envios ja estavam liberados." };
  }

  if (timerRetomar) {
    return {
      ok: true,
      mensagem: `A liberacao ja esta marcada. Se voce voltar ao WhatsApp antes, ela e cancelada.`,
    };
  }

  const segundos = Math.round(RETOMAR_APOS_MS / 1000);
  log(`retomada agendada para daqui a ${segundos}s (${origem})`);

  timerRetomar = setTimeout(() => {
    timerRetomar = null;

    // Confere de novo: a pausa pode ter voltado nesse intervalo.
    if (!enviosPausados()) return;

    try {
      fs.unlinkSync(PAUSA_FILE);
      log(`envios retomados de fato (${origem})`);
    } catch (erro) {
      log(`falha ao retomar: ${erro?.message || erro}`);
    }
  }, RETOMAR_APOS_MS);

  return {
    ok: true,
    mensagem: `Vou liberar os envios em ${segundos} segundos. Se voce voltar ao WhatsApp antes disso, continua pausado.`,
  };
}

function statusAtual() {
  const intencao = lerIntencao();
  const batimento = lerBatimento();
  const pausa = lerPausa();

  // "bot" continua primeiro e com os mesmos valores de sempre: o vigia procura
  // por "bot": "ligado" com expressao regular (vigia-supervisor.ps1:84 e 96).
  return {
    bot: botEstaVivo() ? "ligado" : "desligado",
    envios: enviosPausados() ? "pausados" : "liberados",
    estado,
    ha: tempoNoEstado(),
    pid: botProc?.pid ?? null,
    intencao: intencao.ligada ? "ligada" : "desligada",
    escuta_bloqueada: Boolean(intencao.bloqueada),
    motivo_bloqueio: intencao.bloqueada ? intencao.motivo : null,
    conexao: batimento?.conexao ?? null,
    batimento_idade_s: batimento?.idadeSegundos ?? null,
    modo: batimento?.modo ?? null,
    motivo_modo: batimento?.motivo ?? null,
    pausado_desde: pausa.pausado ? pausa.desde : null,
    pausado_ha_min: pausa.pausado ? pausa.minutos : null,
    // O vigia externo precisa deste campo: sem ele, ele religaria a escuta no
    // meio da rodada do motor e o motor morreria com "o banco continua em uso
    // por outro processo".
    motor: motorRodando ? "rodando" : "parado",
    avisos_esperando: filaDeAvisos.contarFila().esperando,
    avisos_falhados: filaDeAvisos.contarFila().falhados,
    ultimo_motivo_parada: ultimoMotivoParada,
    ultima_saida: ultimaSaida,
    aguardando_confirmacao_religar: aguardandoConfirmacaoReligar,
  };
}

const servidor = http.createServer(async (req, res) => {
  // Tudo dentro do try: um Host malformado faria o new URL lancar, e como o
  // handler e async isso viraria unhandled rejection, derrubando o
  // supervisor e deixando o bot orfao segurando o banco.
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const rota = url.pathname.replace(/\/+$/, "") || "/";

    if (rota === "/" || rota === "/saude") {
      responder(res, 200, { supervisor: "ok" });
      return;
    }

    if (!tokenValido(req, url)) {
      log(`acesso negado em ${rota} (de ${req.socket.remoteAddress})`);
      responder(res, 401, { erro: "token invalido" });
      return;
    }

    const origem = `${req.method} de ${req.socket.remoteAddress}`;

    // Ligar e desligar mudam o mundo real (mensagens saindo). Exigir POST
    // evita que abrir um link no navegador dispare uma campanha.
    const rotasDeAcao = [
      "/ligar",
      "/desligar",
      "/motor",
      "/aprovar",
      "/descartar",
      "/responder",
      "/pausar",
      "/retomar",
      "/liberar",
      "/reiniciar",
    ];

    if (rotasDeAcao.includes(rota) && req.method !== "POST") {
      responder(res, 405, { erro: `use POST em ${rota}` });
      return;
    }

    if (rota === "/status") {
      responder(res, 200, statusAtual());
      return;
    }

    if (rota === "/ligar") {
      // "forcar" existe so para desfazer um bloqueio de proposito. O vigia
      // externo nunca manda forcar, entao ele nao consegue desfazer a decisao
      // de parar de religar: ele recebe 409 e reporta.
      const corpo = await lerCorpoJson(req);
      const forcar =
        Boolean(corpo?.forcar) || url.searchParams.get("forcar") === "1";

      const r = await ligarBot(origem, { forcar });
      responder(res, r.ok ? 200 : 409, { ...r, ...statusAtual() });
      return;
    }

    // Destravar a escuta depois de um caso sem volta resolvido (sessao pareada
    // de novo, WhatsApp Web fechado, banco liberado). E o unico caminho para
    // desfazer um bloqueio, e ele existe para ser usado por ela, no chat ou no
    // atalho, nunca por um processo automatico.
    if (rota === "/reiniciar") {
      // Existe porque o supervisor roda por tarefa do Windows em modo S4U:
      // encerrar o processo de fora exige permissao de administrador, e pedir
      // isso a ela a cada atualizacao de codigo nao e caminho. Aqui ele mesmo
      // sai com codigo de falha, e a tarefa (RestartOnFailure, 1 min) o traz de
      // volta ja com o codigo novo.
      const bot = botEstaVivo();

      responder(res, 200, {
        ok: true,
        mensagem: bot
          ? "Desligue o bot antes de reiniciar o supervisor."
          : "Vou sair agora; a tarefa do Windows me sobe de novo em ate 1 minuto.",
        bot: bot ? "ligado" : "desligado",
      });

      if (bot) return;

      log("reinicio pedido pela rota /reiniciar; saindo para a tarefa me subir");
      setTimeout(() => process.exit(3), 300);
      return;
    }

    if (rota === "/liberar") {
      const antes = lerIntencao();

      if (!antes.bloqueada) {
        responder(res, 200, {
          ok: true,
          mensagem: "A escuta nao estava bloqueada.",
          ...statusAtual(),
        });
        return;
      }

      log(`bloqueio liberado a mao (${origem}; o motivo era ${antes.motivo})`);
      const r = await ligarBot(origem, { forcar: true });
      responder(res, r.ok ? 200 : 409, { ...r, ...statusAtual() });
      return;
    }

    if (rota === "/desligar") {
      const r = await desligarBot(origem);
      responder(res, r.ok ? 200 : 409, { ...r, ...statusAtual() });
      return;
    }

    if (rota === "/motor") {
      const r = await rodarMotor(origem);
      responder(res, r.ok ? 200 : 500, { ...r, ...statusAtual() });
      return;
    }

    if (rota === "/pausar") {
      const r = pausarEnvios(origem);
      responder(res, r.ok ? 200 : 500, { ...r, ...statusAtual() });
      return;
    }

    if (rota === "/retomar") {
      const r = retomarEnvios(origem);
      responder(res, r.ok ? 200 : 500, { ...r, ...statusAtual() });
      return;
    }

    if (rota === "/fila") {
      responder(res, 200, { resumo: await resumoDaFila() });
      return;
    }

    if (rota === "/sugestoes") {
      // O "onde" acompanha a lista de proposito: em 18/08/2026 esta rota
      // devolveu vazio com o arquivo na pasta, e sem saber qual pasta ela
      // estava olhando nao havia como diferenciar "nao achei" de "olhei no
      // lugar errado".
      let arquivosNaPasta = [];
      let diagnostico = {};
      try {
        arquivosNaPasta = fs.readdirSync(PASTA_SUGESTOES);
        const pai = path.join(PASTA_SUGESTOES, "..");
        diagnostico = {
          existe: fs.existsSync(PASTA_SUGESTOES),
          pai_lista: fs.readdirSync(pai).slice(0, 12),
          cwd: process.cwd(),
          localappdata: process.env.LOCALAPPDATA || null,
        };
      } catch (erro) {
        arquivosNaPasta = [`erro ao ler: ${erro?.message || erro}`];
      }

      responder(res, 200, {
        sugestoes: listarSugestoes(),
        onde: PASTA_SUGESTOES,
        arquivos: arquivosNaPasta,
        diagnostico,
      });
      return;
    }

    // Mensagens que os clientes mandaram, para revisar e decidir a resposta.
    if (rota === "/recebidas") {
      const quantas = Math.min(
        Math.max(Number(url.searchParams.get("linhas") || 20) || 20, 1),
        200,
      );

      try {
        const arquivo =
          process.env.ARQUIVO_RECEBIDAS ||
          path.join(PASTA_SUGESTOES, "..", "mensagens-recebidas.jsonl");

        const linhas = fs
          .readFileSync(arquivo, "utf8")
          .split(/\r?\n/)
          .filter((l) => l.trim())
          .slice(-quantas)
          .map((l) => {
            try {
              return JSON.parse(l);
            } catch {
              return null;
            }
          })
          .filter(Boolean);

        responder(res, 200, { recebidas: linhas });
      } catch {
        responder(res, 200, { recebidas: [] });
      }
      return;
    }

    // Ultimas linhas do log, para acompanhar pelo celular.
    if (rota === "/log") {
      const quantas = Math.min(
        Math.max(Number(url.searchParams.get("linhas") || 25) || 25, 1),
        200,
      );

      try {
        const linhas = fs
          .readFileSync(LOG_FILE, "utf8")
          .split(/\r?\n/)
          // O QR e desenhado com blocos, que na tela do celular viram lixo.
          .filter((l) => l.trim() && !/[█▄▀▐▌]/.test(l))
          .slice(-quantas);

        responder(res, 200, { log: linhas.join("\n") });
      } catch (erro) {
        responder(res, 200, {
          log: `(nao consegui ler o log: ${erro?.message || erro})`,
        });
      }
      return;
    }

    if (rota === "/aprovar") {
      const corpo = await lerCorpoJson(req);
      if (!corpo) {
        responder(res, 400, { erro: "corpo invalido" });
        return;
      }

      const id = corpo.id || url.searchParams.get("id");
      if (!id) {
        responder(res, 400, { erro: "informe o id da sugestao" });
        return;
      }

      const r = aprovarSugestao(id, corpo.texto);
      responder(res, r.ok ? 200 : 404, r);
      return;
    }

    if (rota === "/descartar") {
      const corpo = await lerCorpoJson(req);
      const id = corpo?.id || url.searchParams.get("id");
      if (!id) {
        responder(res, 400, { erro: "informe o id da sugestao" });
        return;
      }

      const r = descartarSugestao(id, corpo?.motivo);
      responder(res, r.ok ? 200 : 404, r);
      return;
    }

    if (rota === "/responder") {
      const corpo = await lerCorpoJson(req);
      if (!corpo) {
        responder(res, 400, { erro: "corpo invalido" });
        return;
      }

      const telefone = String(corpo.telefone || "").trim();
      const texto = String(corpo.texto || "").trim();

      // Reagir e um pedido do mesmo tipo: chega na mesma caixa e passa pelas
      // mesmas travas (opt-out, pausa, janela de envio). O que muda e que nao
      // tem texto, e sim um emoji e o id da mensagem que vai receber a reacao.
      const emoji = String(corpo.emoji || "").trim();
      const mensagemId = String(corpo.mensagemId || "").trim();

      if (emoji && !mensagemId) {
        responder(res, 400, {
          erro: "para reagir, informe tambem o mensagemId (sai no /sugestoes)",
        });
        return;
      }

      // Emoji de verdade e curto. O limite existe para o campo nao virar porta
      // de entrada de texto por outro caminho, sem passar pelas travas do texto.
      if (emoji && Array.from(emoji).length > 4) {
        responder(res, 400, { erro: "emoji longo demais" });
        return;
      }

      if (!telefone || (!texto && !emoji)) {
        responder(res, 400, { erro: "informe telefone e texto (ou emoji)" });
        return;
      }

      // Validar aqui e nao so no bot: senao voce receberia "vai enviar" e a
      // mensagem sumiria em silencio do outro lado.
      if (!numeroValido(telefone)) {
        responder(res, 400, {
          erro: "Numero invalido. Use DDD + 9 digitos (11987654321) ou, de fora do Brasil, + e o codigo do pais (+54 9 11 3088-3350).",
        });
        return;
      }

      if (texto.length > 4000) {
        responder(res, 400, { erro: "Texto longo demais (limite 4000 caracteres)." });
        return;
      }

      // Id derivado do conteudo: se o atalho do iPhone reenviar por timeout,
      // continua sendo o mesmo pedido e nao vira mensagem duplicada.
      const idPedido =
        corpo.id ||
        `manual-${require("crypto")
          .createHash("sha256")
          .update(`${telefone}|${texto}|${emoji}|${mensagemId}`)
          .digest("hex")
          .slice(0, 24)}`;

      // O endereco do WhatsApp nem sempre e o telefone + "@s.whatsapp.net":
      // numero no formato antigo escreve de um endereco sem o nono digito.
      // Quem chama pode ja saber o endereco certo (o das mensagens recebidas,
      // por exemplo). Nesse caso ele vai junto e o bot nao precisa descobrir.
      const jid = String(corpo.jid || "").trim();

      if (jid && !/^\d{10,15}@(s\.whatsapp\.net|lid)$/.test(jid)) {
        responder(res, 400, {
          erro: "jid invalido. Use algo como 5511987654321@s.whatsapp.net.",
        });
        return;
      }

      enviarParaCaixaDeRespostas({
        id: idPedido,
        telefone,
        texto,
        ...(emoji ? { emoji, mensagemId } : {}),
        ...(jid ? { jid } : {}),
        origem: emoji ? "reacao_manual" : "resposta_manual",
      });

      responder(res, 200, {
        ok: true,
        mensagem: botEstaVivo()
          ? `${emoji ? "Reacao" : "Resposta"} na fila. O bot vai enviar em instantes.`
          : `${emoji ? "Reacao" : "Resposta"} guardada. O bot envia assim que voce ligar.`,
      });
      return;
    }

    responder(res, 404, { erro: "rota desconhecida" });
  } catch (erro) {
    log(`erro tratando requisicao: ${erro?.message || erro}`);

    try {
      responder(res, 500, { erro: String(erro?.message || erro) });
    } catch {}
  }
});

// ============================================================
// INICIALIZACAO
// ============================================================

if (!TOKEN) {
  console.error(
    "SUPERVISOR_TOKEN nao definido no .env. Sem ele qualquer um na rede poderia ligar/desligar o bot.",
  );
  process.exit(1);
}

servidor.on("error", (erro) => {
  if (erro?.code === "EADDRINUSE") {
    console.error(
      `A porta ${PORT} ja esta em uso. O supervisor provavelmente ja esta rodando.`,
    );
    process.exit(1);
  }

  console.error(`Erro no servidor do supervisor: ${erro?.message || erro}`);
  process.exit(1);
});

servidor.listen(PORT, BIND, () => {
  log(`ouvindo em ${BIND}:${PORT}`);
  log(`bot: ${BOT_SCRIPT}`);
  log(`arquivo de parada: ${STOP_FILE}`);
  log(`log do bot: ${LOG_FILE}`);
  agendarMotor();
  agendarLigarBot();
});

// Rede de seguranca: se o supervisor morrer de forma inesperada, ele deixa
// o pedido de parada gravado. Assim o bot nao fica orfao segurando o banco
// e travando o motor sem ninguem entender por que.
function armarParadaDeEmergencia(motivo) {
  if (!botEstaVivo()) return;

  try {
    fs.writeFileSync(STOP_FILE, `parada de emergencia (${motivo}) em ${agora()}\n`);
    log(`parada de emergencia gravada (${motivo})`);
  } catch (erro) {
    log(`falha ao gravar parada de emergencia: ${erro?.message || erro}`);
  }
}

process.on("exit", () => armarParadaDeEmergencia("supervisor saindo"));
process.on("SIGHUP", () => encerrarSupervisor("SIGHUP"));
process.on("SIGBREAK", () => encerrarSupervisor("SIGBREAK"));

process.on("uncaughtException", (erro) => {
  log(`ERRO NAO TRATADO: ${erro?.stack || erro?.message || erro}`);
  armarParadaDeEmergencia("erro nao tratado");
});

process.on("unhandledRejection", (erro) => {
  log(`PROMESSA REJEITADA SEM TRATAMENTO: ${erro?.message || erro}`);
});

async function encerrarSupervisor(origem) {
  log(`encerrando supervisor (${origem})`);

  if (botEstaVivo()) {
    log("desligando o bot antes de sair...");
    // manterIntencao: o supervisor saindo nao e a Luana desligando a escuta. Se
    // isso e o Windows reiniciando, a intencao no disco e o unico fio que faz o
    // sistema voltar do outro lado do reinicio.
    await desligarBot(`supervisor:${origem}`, { manterIntencao: true });
  }

  servidor.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on("SIGINT", () => {
  encerrarSupervisor("SIGINT");
});
