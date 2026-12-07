const STOP_WORDS = new Set(['da', 'de', 'do', 'das', 'dos', 'e', 'em', 'a', 'o', 'os', 'as', 'um', 'uns', 'uma', 'umas']);

function normStr(s) {
  return String(s || '').toLowerCase().trim()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, '');
}

function workerScore(workerName, descricao) {
  const words = normStr(workerName).split(/\s+/)
    .filter(w => w.length >= 2 && !STOP_WORDS.has(w));
  if (!words.length) return 0;
  const nDesc = normStr(descricao);
  return words.filter(w => nDesc.includes(w)).length;
}

function classifyTransfer(txDate, refMes) {
  if (!txDate || !refMes) return null;
  const [refYear, refMonth] = refMes.split('-').map(Number);
  const [txYear, txMonth, txDay] = txDate.split('-').map(Number);

  const monthDiff = (txYear - refYear) * 12 + (txMonth - refMonth);
  if (monthDiff === 0) {
    return (txDay >= 1 && txDay <= 6) || txDay >= 16 ? 'Adiantamento'
         : txDay >= 7 && txDay <= 15 ? 'Liquidação' : null;
  }
  if (monthDiff === 1) {
    return (txDay >= 1 && txDay <= 6) || txDay >= 16 ? 'Adiantamento'
         : txDay >= 7 && txDay <= 15 ? 'Liquidação' : null;
  }
  return null;
}

function toDisplayDate(isoDate) {
  if (!isoDate) return '';
  const [y, m, d] = isoDate.split('-');
  return `${d}.${m}.${y}`;
}

function txKeyDe(tx) {
  return `${tx.data}|${tx.descricao}|${tx.amount}`;
}

// Mesmo critério de janela usado por classifyTransfer: um pagamento
// referente ao mês N pode legitimamente aparecer no extrato bancário
// no próprio mês N ou até meados do mês seguinte (N+1).
function dentroDaJanelaMesReferencia(txDate, mesReferencia) {
  if (!txDate || !mesReferencia) return false;
  const [refYear, refMonth] = mesReferencia.split('-').map(Number);
  const [txYear, txMonth] = txDate.split('-').map(Number);
  if (!refYear || !refMonth || !txYear || !txMonth) return false;
  const monthDiff = (txYear - refYear) * 12 + (txMonth - refMonth);
  return monthDiff === 0 || monthDiff === 1;
}

// Deteta se uma transação não identificada corresponde a um lote SEPA já
// gravado (sepa_exports) — valor bate (±1 cêntimo) e a transação cai dentro
// da janela válida para o mes_referencia do lote (mesmo critério de
// classifyTransfer — created_at do XML não é fiável para isto, já que pode
// ser gerado/reprocessado muito depois do pagamento real ter sido feito).
function encontrarLoteCandidato(tx, sepaExports) {
  const valorAbs = Math.abs(Number(tx.amount) || 0);
  for (const exp of sepaExports) {
    if (Math.abs(valorAbs - Number(exp.valor_total || 0)) > 0.01) continue;
    if (!dentroDaJanelaMesReferencia(tx.data, exp.mes_referencia)) continue;
    return exp;
  }
  return null;
}

// aliases: [{ pattern: string, worker_name: string }]
// paymentsMap: optional { [workerKey]: { [mes]: [{ amount, data, type }, ...] } } — pre-populated from movimentacao_recibo_links
// sepaExports: optional [{ id, created_at, mes_referencia, tipo, valor_total, items: [{worker_id, worker_name, valor, receipt_validation_id}] }]
// batchLinks: optional [{ tx_key, worker_id, mes, amount, tx_data, sepa_export_id }] — já confirmados, de sepa_batch_links
// ajustesManuais: optional { [worker_id]: { [mes]: valor } } — Ajuste Manual (RecibosCalculadora.jsx
// secção 4 "Bruto Alvo"), gravado em resumo_observacoes.ajuste_manual_valor. Soma-se a expected_amount
// (vindo de receipt_validations.liquido_extraido) para o caso de o ajuste ter sido gravado/alterado
// depois do último recibo processado — sem isto, o saldo pendente ficaria desatualizado até o
// recibo ser regenerado e reprocessado.
export function runReconciliacaoSalarial({ recibos, transacoes, ano, aliases = [], tolerancia = 0.01, paymentsMap = null, sepaExports = [], batchLinks = [], ajustesManuais = {} }) {
  const txDebito = transacoes.filter(t => t.tipo === 'debito' && t.valor > 0);

  // Build worker map from receipts
  const workerMap = {};
  recibos.forEach(r => {
    const key = normStr(r.worker_name);
    if (!workerMap[key]) {
      workerMap[key] = {
        employee_name: r.worker_name,
        employee_id: String(r.worker_id || ''),
        months: [],
        _monthsMap: {},
      };
    }
    const entry = workerMap[key];
    if (!entry._monthsMap[r.mes]) {
      const monthData = {
        month: r.mes,
        expected_amount: parseFloat(r.liquido_extraido) || 0,
        receipt_validation_id: r.id ?? null,
        transfers: [],
      };
      entry._monthsMap[r.mes] = monthData;
      entry.months.push(monthData);
    }
  });

  // Pre-populate transfers from movimentacao_recibo_links (paymentsMap)
  if (paymentsMap) {
    Object.values(workerMap).forEach(w => {
      const wPayments = paymentsMap[w.employee_id] || paymentsMap[normStr(w.employee_name)] || {};
      Object.entries(wPayments).forEach(([mes, transfers]) => {
        const monthData = w._monthsMap[mes];
        if (!monthData) { return; }
        (transfers || []).forEach(pay => {
          const alreadyAdded = monthData.transfers.some(
            t => t.data === pay.data && t.amount === pay.amount && t.type === pay.type
          );
          if (!alreadyAdded) {
            monthData.transfers.push({ date: toDisplayDate(pay.data), data: pay.data, amount: pay.amount, type: pay.type, linkId: pay.linkId });
          }
        });
      });
    });
  }

  // Pre-populate transfers from lotes SEPA já confirmados (sepa_batch_links)
  if (batchLinks.length) {
    const porTrabalhador = {};
    batchLinks.forEach(l => {
      if (!l.worker_id) return;
      if (!porTrabalhador[l.worker_id]) porTrabalhador[l.worker_id] = [];
      porTrabalhador[l.worker_id].push(l);
    });
    Object.values(workerMap).forEach(w => {
      (porTrabalhador[w.employee_id] || []).forEach(l => {
        const monthData = w._monthsMap[l.mes];
        if (!monthData) return;
        const alreadyAdded = monthData.transfers.some(t => t.linkId === l.id && t.type === 'Lote SEPA');
        if (!alreadyAdded) {
          monthData.transfers.push({ date: toDisplayDate(l.tx_data), data: l.tx_data, amount: Number(l.amount) || 0, type: 'Lote SEPA', linkId: l.id });
        }
      });
    });
  }

  const matchedIndices = new Set();

  txDebito.forEach((tx, idx) => {
    const desc = tx.descricao || '';
    // Only consider salary transfers: debits with "P/" or "TRF" prefix
    if (!/^(TRF|P\/)/i.test(desc)) return;

    // 1. Check manual aliases first (exact substring in description)
    let targetWorker = null;
    const nDesc = normStr(desc);
    for (const alias of aliases) {
      if (alias.pattern && nDesc.includes(normStr(alias.pattern))) {
        targetWorker = workerMap[normStr(alias.worker_name)] ?? null;
        if (targetWorker) break;
      }
    }

    // 2. Fallback: score-based automatic matching
    if (!targetWorker) {
      let bestScore = 0;
      Object.values(workerMap).forEach(w => {
        const score = workerScore(w.employee_name, desc);
        if (score > bestScore) { bestScore = score; targetWorker = w; }
      });
      if (!targetWorker || bestScore < 2) return; // unmatched
    }

    matchedIndices.add(idx);

    // Only auto-match if paymentsMap is not provided
    // (if paymentsMap exists, transfers are pre-populated from movLinks and should not be re-added)
    if (paymentsMap) return;

    Object.values(targetWorker._monthsMap).forEach(monthData => {
      const type = classifyTransfer(tx.data, monthData.month);
      if (!type) return;
      const alreadyAdded = monthData.transfers.some(
        t => t.date === toDisplayDate(tx.data) && t.amount === tx.valor && t.type === type
      );
      if (!alreadyAdded) {
        monthData.transfers.push({ date: toDisplayDate(tx.data), amount: tx.valor, type });
      }
    });
  });

  // Unmatched debits — returned so the UI can let the user assign them manually
  const jaLigadasALote = new Set(batchLinks.map(l => l.tx_key));
  const unmatched_transactions = txDebito
    .filter((_, i) => !matchedIndices.has(i))
    .map(tx => ({ date: toDisplayDate(tx.data), data: tx.data, amount: tx.valor, descricao: tx.descricao, run_id: tx.run_id ?? null }))
    .filter(tx => !jaLigadasALote.has(txKeyDe(tx)))
    .map(tx => {
      const loteCandidato = encontrarLoteCandidato(tx, sepaExports);
      return loteCandidato ? { ...tx, loteCandidato } : tx;
    });

  const employees = Object.values(workerMap)
    .filter(w => w.months.length > 0)
    .map(w => ({
      employee_name: w.employee_name,
      employee_id: w.employee_id,
      months: w.months
        .sort((a, b) => a.month.localeCompare(b.month))
        .map(m => {
          const ajusteManual = Number(ajustesManuais[w.employee_id]?.[m.month]) || 0;
          const expectedEfetivo = Math.round((m.expected_amount + ajusteManual) * 100) / 100;
          const total_paid = Math.round(m.transfers.reduce((s, t) => s + t.amount, 0) * 100) / 100;
          const balance = Math.round((expectedEfetivo - total_paid) * 100) / 100;
          return {
            month: m.month,
            expected_amount: expectedEfetivo,
            ajuste_manual: ajusteManual,
            receipt_validation_id: m.receipt_validation_id,
            total_paid,
            balance,
            status: Math.abs(balance) <= tolerancia ? 'Match Exato' : 'Saldo Pendente',
            transfers: m.transfers,
          };
        }),
    }));

  const totalExact = employees.reduce((s, e) => s + e.months.filter(m => m.status === 'Match Exato').length, 0);
  const totalPending = employees.reduce((s, e) => s + e.months.filter(m => m.status === 'Saldo Pendente').length, 0);

  return {
    reconciliation_period: String(ano || new Date().getFullYear()),
    summary: {
      total_employees_processed: employees.length,
      total_exact_matches: totalExact,
      total_pending_balances: totalPending,
    },
    employees,
    unmatched_transactions,
  };
}
