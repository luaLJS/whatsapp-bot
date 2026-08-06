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

  const corpo = {
    topic: NTFY_TOPIC,
    title: titulo,
    message: mensagem,
  };

  if (opcoes.prioridade) corpo.priority = opcoes.prioridade;
  if (opcoes.tags) corpo.tags = [].concat(opcoes.tags);
  if (opcoes.acoes) corpo.actions = opcoes.acoes;

  // Com timeout: sem isso, o ntfy fora do ar seguraria a resposta do
  // /desligar ate o TCP desistir, e o atalho do iPhone pareceria travado.
  const controlador = new AbortController();
  const timeout = setTimeout(() => controlador.abort(), 10000);

  try {
    const resp = await fetch(`${NTFY_SERVER}/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(corpo),
      signal: controlador.signal,
    });

    if (!resp.ok) {
      log(`aviso: ntfy respondeu ${resp.status}`);
    }
  } catch (erro) {
    log(`aviso: falha ao notificar: ${erro?.message || erro}`);
  } finally {
    clearTimeout(timeout);
  }
}

// Botao "Ligar bot" dentro da notificacao.
//
// ATENCAO: o ntfy.sh e um servidor publico de terceiros, e o botao carrega
// o token do supervisor. Por isso o botao so e incluido se voce ligar
// NTFY_BOTAO_LIGAR=true no .env. Por padrao a notificacao vem sem botao e
// voce liga pelo atalho do iPhone, que guarda o token localmente.
function acaoLigarBot() {
  if (String(process.env.NTFY_BOTAO_LIGAR || "false").toLowerCase() !== "true") {
    return undefined;
  }

  if (!URL_PUBLICA || !TOKEN) return undefined;

  return [
    {
      action: "http",
      label: "Ligar bot",
      url: `${URL_PUBLICA}/ligar`,
      method: "POST",
      headers: { "X-Token": TOKEN },
      clear: true,
    },
  ];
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

async function ligarBot(origem) {
  if (botEstaVivo() || estado === "iniciando") {
    return { ok: false, mensagem: "O bot ja esta ligado." };
  }

  if (estado === "parando") {
    return {
      ok: false,
      mensagem: "O bot ainda esta encerrando. Tente de novo em instantes.",
    };
  }

  cancelarPerguntaReligar();
  cancelarReligada("ligar pedido");
  // Sobra de uma parada anterior faria o bot encerrar assim que subisse.
  limparStopFile("antes de ligar");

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
      religarAposQueda(code);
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

async function desligarBot(origem) {
  // Antes de qualquer coisa: se havia uma religada agendada, cancela.
  // Voce pediu para desligar, entao ele nao pode voltar sozinho depois.
  cancelarReligada(`desligar pedido por ${origem}`);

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
// "Sempre ligado" so e verdade se o bot voltar sozinho quando cai (internet,
// WhatsApp desconectando, erro). Mas religar sem limite seria pior: se o
// motivo se repetir (sessao expirada, conflito), o bot entraria num ciclo de
// subir e cair. Por isso contamos as quedas numa janela de tempo e paramos
// de tentar quando passa do limite.
const MAX_RELIGADAS = Number(process.env.MAX_RELIGADAS_SEGUIDAS || 5);
const JANELA_RELIGADAS_MS = 30 * 60 * 1000;
const ESPERA_ANTES_DE_RELIGAR_MS = 15000;

let quedasRecentes = [];
let timerReligar = null;

// Cancela uma religada agendada. Essencial: se voce abrir o WhatsApp logo
// depois de uma queda, o pedido de desligar precisa cancelar a religada,
// senao o bot voltaria sozinho no meio do seu uso do aplicativo.
function cancelarReligada(motivo) {
  if (!timerReligar) return;
  clearTimeout(timerReligar);
  timerReligar = null;
  log(`religada automatica cancelada (${motivo})`);
}

function religarAposQueda(code) {
  const agoraMs = Date.now();
  quedasRecentes = quedasRecentes.filter((t) => agoraMs - t < JANELA_RELIGADAS_MS);
  quedasRecentes.push(agoraMs);

  if (quedasRecentes.length > MAX_RELIGADAS) {
    log(`bot caiu ${quedasRecentes.length}x em 30min; nao vou religar sozinho`);
    notificar(
      "Bot caindo repetidamente",
      `O bot caiu ${quedasRecentes.length} vezes em 30 minutos (ultimo codigo ${code}). Parei de religar sozinho para nao ficar num ciclo. Precisa olhar o bot.log.`,
      { prioridade: 5, tags: "rotating_light" },
    );
    return;
  }

  log(`bot caiu (codigo ${code}); religando em ${ESPERA_ANTES_DE_RELIGAR_MS / 1000}s`);

  // Uma queda isolada, com religada automatica, nao precisa te interromper.
  // So avisamos a partir da segunda vez, que ja indica problema de verdade.
  if (quedasRecentes.length > 1) {
    notificar(
      "Bot caiu e voltou",
      `O bot encerrou sozinho (codigo ${code}) e ja religou. Foi a ${quedasRecentes.length}a vez em 30 minutos.`,
      { prioridade: 4, tags: "warning" },
    );
  }

  clearTimeout(timerReligar);
  timerReligar = setTimeout(async () => {
    timerReligar = null;

    if (botEstaVivo() || estado === "parando" || estado === "iniciando") return;

    const r = await ligarBot("religada automatica apos queda");
    log(`religada automatica: ${r.mensagem}`);

    if (!r.ok) {
      await notificar("Nao consegui religar o bot", r.mensagem, {
        prioridade: 5,
        tags: "rotating_light",
      });
    }
  }, ESPERA_ANTES_DE_RELIGAR_MS);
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
// MOTOR (pipeline 2x por dia)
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
      const parada = await desligarBot("motor");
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
    ultimaRodadaMotor = { quando: agora(), ok: true, passos };

    await notificar(
      "Motor rodou",
      `Atualizei os dados em ${minutos} min.\n\n${resumo}\n\n${passos.join("\n")}`,
      { tags: "gear" },
    );

    return { ok: true, mensagem: "Motor concluido.", passos, resumo };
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
    if (botEstavaLigado && !botEstaVivo()) {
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

  if (botEstaVivo()) {
    marcarHorarioCuidado(ARQUIVO_MARCA_LIGADA, horario, "bot ja estava ligado");
    log(`ligar automatico ${horario}: o bot ja estava ligado`);
    return;
  }

  // Marca antes de ligar: o horario de hoje so pode ser resolvido uma vez.
  // Assim um desligar manual seu depois disso continua valendo ate amanha.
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

function agendarLigarBot() {
  if (!LIGAR_BOT_HORARIOS.length) {
    log("ligar automatico: nenhum horario configurado");
    return;
  }

  log(`ligar automatico: horarios -> ${LIGAR_BOT_HORARIOS.join(", ")}`);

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
  const conferir = (gatilho) =>
    conferirLigadaAutomatica(gatilho).catch((erro) =>
      log(`ligar automatico falhou: ${erro?.message || erro}`),
    );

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
function numeroValido(telefone) {
  let digitos = String(telefone || "").replace(/\D/g, "");
  if (digitos.startsWith("55")) digitos = digitos.slice(2);
  return digitos.length === 11;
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

function descartarSugestao(id) {
  const arquivo = path.join(PASTA_SUGESTOES, `${String(id).replace(/[^\w.-]/g, "")}.json`);

  if (!fs.existsSync(arquivo)) {
    return { ok: false, mensagem: "Nao encontrei essa sugestao." };
  }

  try {
    fs.unlinkSync(arquivo);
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
  return {
    bot: botEstaVivo() ? "ligado" : "desligado",
    envios: enviosPausados() ? "pausados" : "liberados",
    estado,
    ha: tempoNoEstado(),
    pid: botProc?.pid ?? null,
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
      const r = await ligarBot(origem);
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
      responder(res, 200, { sugestoes: listarSugestoes() });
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

      const r = descartarSugestao(id);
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

      if (!telefone || !texto) {
        responder(res, 400, { erro: "informe telefone e texto" });
        return;
      }

      // Validar aqui e nao so no bot: senao voce receberia "vai enviar" e a
      // mensagem sumiria em silencio do outro lado.
      if (!numeroValido(telefone)) {
        responder(res, 400, {
          erro: "Numero invalido. Use DDD + 9 digitos, por exemplo 11987654321.",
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
          .update(`${telefone}|${texto}`)
          .digest("hex")
          .slice(0, 24)}`;

      enviarParaCaixaDeRespostas({
        id: idPedido,
        telefone,
        texto,
        origem: "resposta_manual",
      });

      responder(res, 200, {
        ok: true,
        mensagem: botEstaVivo()
          ? "Resposta na fila. O bot vai enviar em instantes."
          : "Resposta guardada. O bot vai enviar assim que voce ligar.",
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
    await desligarBot(`supervisor:${origem}`);
  }

  servidor.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on("SIGINT", () => {
  encerrarSupervisor("SIGINT");
});
