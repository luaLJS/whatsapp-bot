// A regra de "pra qual numero vai" mora aqui, num lugar so. O bot e o
// supervisor usam a mesma: antes cada um tinha a sua, e os dois so aceitavam
// numero do Brasil.
//
// Por que existe (12/11/2026): a Livia, da Argentina (+54 9 11 3088-3350),
// escreveu e nao dava para responder pelo bot; a boas-vindas dela foi marcada
// "numero invalido" e queimada para sempre. E o mesmo defeito pegava gente do
// Brasil: quem tem DDD 55 (RS) tinha o DDD confundido com o codigo do pais, e
// (55) 99986-2841 e (55) 99991-5271 perderam campanha do mesmo jeito.
//
// A regra:
//   - com "+" na frente, o numero ja traz o codigo do pais. "+55" e Brasil;
//     qualquer outro codigo vale como esta escrito.
//   - sem "+", e Brasil, como sempre foi. O "55" de pais so e tirado quando o
//     numero tem 12 ou 13 digitos; com 10 ou 11, o 55 e DDD. E a mesma regra
//     do DW (gold.whatsapp_phone_sem_pais).
//   - sem "+" e com 12 a 15 digitos que nao comecam com 55, e numero de fora
//     escrito sem o "+". E assim que ele chega do proprio WhatsApp (o endereco
//     da conversa tem so digitos). O cadastro do app nunca gera esse formato
//     para numero do Brasil: a mascara e (##) #####-####.

const CODIGO_BRASIL = "55";

// Conta antiga, registrada antes do 9o digito, chega com 12 (55 + DDD + 8).
// So mexemos em CELULAR: 8 digitos comecando entre 6 e 9. Telefone fixo
// comeca entre 2 e 5 e nao leva o 9, entao fica como esta. Numero de fora
// nunca passa por aqui com efeito: ele nao comeca com 55.
function completarNonoDigitoBrasil(digitos) {
  if (typeof digitos !== "string") return digitos;
  if (digitos.length !== 12 || !digitos.startsWith(CODIGO_BRASIL)) return digitos;

  const ddd = digitos.slice(2, 4);
  const local = digitos.slice(4);

  if (!/^[6-9]/.test(local)) return digitos;

  return `${CODIGO_BRASIL}${ddd}9${local}`;
}

// Numero de fora: devolve os digitos com o codigo do pais, ou null se nao der
// para ser. Devolve undefined quando o numero e do Brasil (quem chama segue
// para a regra brasileira).
function numeroDeFora(bruto, digitos) {
  const comMais = bruto.startsWith("+");

  if (comMais) {
    if (digitos.startsWith(CODIGO_BRASIL)) return undefined;
    // Padrao internacional (E.164): ate 15 digitos com o codigo do pais. Menos
    // de 8 nao e telefone de ninguem.
    return digitos.length >= 8 && digitos.length <= 15 ? digitos : null;
  }

  if (
    digitos.length >= 12 &&
    digitos.length <= 15 &&
    !digitos.startsWith(CODIGO_BRASIL)
  ) {
    return digitos;
  }

  return undefined;
}

// Devolve so digitos, com o codigo do pais na frente (Brasil: 13 digitos,
// 55 + DDD + 9 digitos), ou null quando nao da para mandar mensagem.
function normalizarNumero(phone) {
  if (!phone) return null;

  const bruto = String(phone).trim();
  const digitos = bruto.replace(/\D/g, "");
  if (!digitos) return null;

  const deFora = numeroDeFora(bruto, digitos);
  if (deFora !== undefined) return deFora;

  // Brasil. O 55 de pais so sai quando o tamanho mostra que ele esta ali:
  // em "(55) 99986-2841" o 55 e DDD do RS.
  let nacional = digitos;
  if (
    digitos.startsWith(CODIGO_BRASIL) &&
    (digitos.length === 12 || digitos.length === 13)
  ) {
    nacional = digitos.slice(2);
  }

  // precisa ter DDD + numero
  if (nacional.length < 10) return null;

  let numeroFinal = CODIGO_BRASIL + nacional;

  if (numeroFinal.length === 12) {
    numeroFinal = completarNonoDigitoBrasil(numeroFinal);
  }

  // celular do Brasil tem exatamente 13 digitos; fixo continua recusado
  if (numeroFinal.length !== 13) return null;

  return numeroFinal;
}

module.exports = { normalizarNumero, completarNonoDigitoBrasil };
