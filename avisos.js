// ============================================================
// FILA DE AVISOS EM DISCO
// ============================================================
//
// Por que existe: ate 17/08/2026 o aviso no celular era disparado e esquecido.
// Um POST para o ntfy, sem retentativa, sem fila, sem registro. Se a rede
// piscasse naquele segundo, o aviso simplesmente nao existia - e o aviso que
// mais se perde e justamente o "o sistema caiu", porque quando o sistema cai a
// rede costuma estar ruim tambem.
//
// Como funciona: o aviso e GRAVADO antes de qualquer tentativa. Se o servidor
// aceitar, o arquivo some. Se nao aceitar, ele fica na pasta e o supervisor
// tenta de novo, de minuto em minuto, com espera crescente.
//
// Duas coisas honestas sobre o que isto garante:
//  - garante "pelo menos uma vez", nao "exatamente uma vez". Se o processo
//    morrer entre o servidor aceitar e o arquivo ser apagado, o aviso sai duas
//    vezes. Aviso repetido incomoda; aviso perdido deixou a Luana 5h30 no
//    escuro em 14/08. A escolha e proposital.
//  - "aceito pelo servidor" NAO e "entregue no celular". O ntfy confirma que
//    recebeu a publicacao, nao que o telefone dela mostrou. Nenhum codigo nosso
//    ve a tela dela, e chamar isso de entrega seria a mesma mentira que o
//    "enviado" das mensagens.

const fs = require("fs");
const path = require("path");

const PASTA_AVISOS =
  process.env.PASTA_AVISOS ||
  path.join(
    process.env.PASTA_SUGESTOES ||
      path.join(process.env.LOCALAPPDATA || __dirname, "ReceitechBot", "sugestoes"),
    "..",
    "avisos",
  );

const PASTA_FALHADOS = path.join(PASTA_AVISOS, "falhados");

// Depois de tantas tentativas, para de tentar e guarda para conferencia. Com a
// espera crescente abaixo, 8 tentativas cobrem uma boa parte de um dia.
const MAX_TENTATIVAS = 8;

// Um aviso preso "em envio" por mais que isto teve o dono morto no meio.
const POSSE_ABANDONADA_MS = 5 * 60 * 1000;

function garantirPasta(pasta) {
  try {
    if (!fs.existsSync(pasta)) fs.mkdirSync(pasta, { recursive: true });
  } catch {}
}

function ntfyConfig() {
  return {
    servidor: process.env.NTFY_SERVER || "https://ntfy.sh",
    topico: process.env.NTFY_TOPIC || "",
    token: process.env.NTFY_TOKEN || "",
  };
}

// Nome ordenavel por horario: a fila sai na ordem em que os avisos nasceram.
function nomeDoArquivo() {
  const agora = new Date().toISOString().replace(/[:.]/g, "-");
  const sorte = Math.random().toString(36).slice(2, 8);
  return agora + "-" + sorte + ".json";
}

function gravar(aviso) {
  garantirPasta(PASTA_AVISOS);

  const destino = path.join(PASTA_AVISOS, nomeDoArquivo());
  const temporario = destino + ".tmp";

  // .tmp + rename: quem estiver drenando nunca pega um arquivo pela metade.
  fs.writeFileSync(temporario, JSON.stringify(aviso, null, 2), "utf8");
  fs.renameSync(temporario, destino);

  return destino;
}

async function publicar(aviso) {
  const config = ntfyConfig();
  if (!config.topico) return { ok: false, motivo: "NTFY_TOPIC nao configurado" };

  const corpo = {
    topic: config.topico,
    title: aviso.titulo,
    message: aviso.texto,
    priority: aviso.prioridade || 3,
  };

  if (aviso.tags) corpo.tags = String(aviso.tags).split(",");
  if (aviso.acoes) corpo.actions = aviso.acoes;

  const cabecalhos = { "Content-Type": "application/json" };
  if (config.token) cabecalhos.Authorization = "Bearer " + config.token;

  const controle = new AbortController();
  const relogio = setTimeout(() => controle.abort(), 10000);

  try {
    const resposta = await fetch(config.servidor + "/", {
      method: "POST",
      headers: cabecalhos,
      body: JSON.stringify(corpo),
      signal: controle.signal,
    });

    if (!resposta.ok) {
      return { ok: false, motivo: "o servidor respondeu " + resposta.status };
    }

    return { ok: true };
  } catch (erro) {
    const motivo =
      erro && erro.name === "AbortError"
        ? "demorou demais"
        : String((erro && erro.message) || erro);
    return { ok: false, motivo };
  } finally {
    clearTimeout(relogio);
  }
}

// O caminho que todo aviso do sistema usa. Grava primeiro, tenta depois.
async function avisar(titulo, texto, opcoes) {
  const op = opcoes || {};

  const aviso = {
    titulo,
    texto,
    prioridade: op.prioridade || 3,
    tags: op.tags || null,
    acoes: op.acoes || null,
    criadoEm: new Date().toISOString(),
    tentativas: 0,
    ultimoErro: null,
    origem: op.origem || "sistema",
  };

  let arquivo = null;
  try {
    arquivo = gravar(aviso);
  } catch (erro) {
    // Nao conseguir gravar nao pode impedir a tentativa: melhor um aviso sem
    // rede de seguranca do que nenhum aviso.
    console.log("[aviso] nao consegui gravar na fila: " + ((erro && erro.message) || erro));
  }

  const r = await publicar(aviso);

  if (r.ok) {
    if (arquivo) {
      try {
        fs.unlinkSync(arquivo);
      } catch {}
    }
    return { ok: true };
  }

  console.log("[aviso] nao saiu (" + r.motivo + "); fica na fila para tentar de novo");
  return { ok: false, motivo: r.motivo, naFila: Boolean(arquivo) };
}

// Espera crescente por tentativa: 2min, 4, 8, 16, 32, 64, 128.
function esperaDaTentativa(tentativas) {
  return Math.min(Math.pow(2, tentativas), 128) * 60 * 1000;
}

function listarPendentes() {
  garantirPasta(PASTA_AVISOS);

  try {
    return fs
      .readdirSync(PASTA_AVISOS)
      .filter((n) => n.endsWith(".json"))
      .sort();
  } catch {
    return [];
  }
}

// Devolve para a fila o que ficou preso com um dono que morreu no meio.
function devolverPresos() {
  try {
    for (const nome of fs.readdirSync(PASTA_AVISOS)) {
      if (nome.indexOf(".enviando-") < 0) continue;

      const caminho = path.join(PASTA_AVISOS, nome);
      const idade = Date.now() - fs.statSync(caminho).mtimeMs;

      if (idade > POSSE_ABANDONADA_MS) {
        const original = path.join(PASTA_AVISOS, nome.split(".enviando-")[0]);
        try {
          fs.renameSync(caminho, original);
          console.log("[aviso] devolvi para a fila um aviso preso: " + nome);
        } catch {}
      }
    }
  } catch {}
}

// Le um aviso do disco, seja qual for a mao que escreveu.
//
// Duas armadilhas, as duas encontradas em 10/09/2026:
//
//  - BOM. O vigia-supervisor.ps1 grava com Set-Content -Encoding utf8, e o
//    PowerShell 5.1 poe um BOM na frente. JSON.parse estoura com ele, entao o
//    aviso era descartado em silencio pelo catch e nunca saia.
//  - Outro formato. O .ps1 grava o corpo do ntfy cru (title/message/priority),
//    e nao o formato daqui (titulo/texto/prioridade). Sem traduzir, o aviso
//    seria publicado com titulo e texto vazios: notificacao muda no celular,
//    que e pior do que nenhuma.
function lerAviso(caminho) {
  let bruto;
  try {
    bruto = fs.readFileSync(caminho, "utf8").replace(/^﻿/, "");
  } catch {
    return null;
  }

  let dados;
  try {
    dados = JSON.parse(bruto);
  } catch {
    return null;
  }

  if (!dados || typeof dados !== "object") return null;

  // Formato de casa passa direto; o do .ps1 e traduzido aqui.
  const titulo = dados.titulo || dados.title || null;
  const texto = dados.texto || dados.message || null;

  if (!titulo && !texto) return null;

  return {
    ...dados,
    titulo,
    texto,
    prioridade: dados.prioridade || dados.priority || 3,
  };
}

// Drena a fila. Roda no supervisor, de minuto em minuto. Devolve quantos sairam.
async function drenar() {
  garantirPasta(PASTA_AVISOS);
  garantirPasta(PASTA_FALHADOS);
  devolverPresos();

  let sairam = 0;

  for (const nome of listarPendentes()) {
    const caminho = path.join(PASTA_AVISOS, nome);

    const aviso = lerAviso(caminho);
    if (!aviso) continue;

    const desdeUltima =
      Date.now() - Date.parse(aviso.ultimaTentativaEm || aviso.criadoEm);

    if (aviso.tentativas > 0 && desdeUltima < esperaDaTentativa(aviso.tentativas)) {
      continue;
    }

    // Posse pelo rename: se dois processos tentarem o mesmo aviso, so um
    // consegue renomear, e o outro segue em frente.
    const emEnvio = caminho + ".enviando-" + process.pid;
    try {
      fs.renameSync(caminho, emEnvio);
    } catch {
      continue;
    }

    const r = await publicar(aviso);

    if (r.ok) {
      try {
        fs.unlinkSync(emEnvio);
      } catch {}
      sairam++;
      continue;
    }

    aviso.tentativas = (aviso.tentativas || 0) + 1;
    aviso.ultimaTentativaEm = new Date().toISOString();
    aviso.ultimoErro = r.motivo;

    const desistiu = aviso.tentativas >= MAX_TENTATIVAS;
    const destino = desistiu ? path.join(PASTA_FALHADOS, nome) : caminho;

    try {
      fs.writeFileSync(emEnvio, JSON.stringify(aviso, null, 2), "utf8");
      fs.renameSync(emEnvio, destino);
    } catch {}

    if (desistiu) {
      console.log(
        "[aviso] desisti depois de " + MAX_TENTATIVAS + " tentativas: " + aviso.titulo,
      );
    }
  }

  return sairam;
}

function contarFila() {
  garantirPasta(PASTA_AVISOS);

  let esperando = 0;
  let falhados = 0;

  try {
    esperando = fs.readdirSync(PASTA_AVISOS).filter((n) => n.endsWith(".json")).length;
  } catch {}

  try {
    falhados = fs.existsSync(PASTA_FALHADOS)
      ? fs.readdirSync(PASTA_FALHADOS).filter((n) => n.endsWith(".json")).length
      : 0;
  } catch {}

  return { esperando, falhados };
}

module.exports = { avisar, drenar, contarFila, PASTA_AVISOS };
