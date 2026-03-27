import './bootstrap/env.js';
import express from 'express';
import { assertApiKey } from './auth/guard.js';
import { resolveLLMRuntime } from './llm/runtime.js';
import { writeRuntimeLog } from './logging/runtime.js';
import { loadOrderListContext } from './order-list/context.js';
import { planOrderListPrompt } from './order-list/planner.js';
import { buildOrderListQuery, renderDebugSql, summarizeAppliedFilters } from './order-list/query.js';
import { runSelectQueryWithValues } from './db/mysql.js';
import { buildCorsHeaders } from './http/cors.js';

const app = express();
app.use(express.json({ limit: '1mb' }));

function getRequestId(req) {
  return req.headers?.['x-session-id'] || `order-ai-${Date.now()}`;
}

async function logStep(level, req, step, meta = {}) {
  const requestId = getRequestId(req);
  await writeRuntimeLog(level, step, { requestId, ...meta });
}

function applyCors(req, res) {
  const headers = buildCorsHeaders(req);
  for (const [key, value] of Object.entries(headers)) {
    res.setHeader(key, value);
  }
}

function sendJson(req, res, status, payload) {
  applyCors(req, res);
  return res.status(status).json(payload);
}

async function resolveCustomerReferenceFilters(plan, context, marketplaceUserId) {
  const filters = Array.isArray(plan?.filters) ? plan.filters : [];
  const resolvedFilters = [];

  for (const filter of filters) {
    if (filter.field !== 'customer_email' && filter.field !== 'customer_phone') {
      resolvedFilters.push(filter);
      continue;
    }

    const column = filter.field === 'customer_email' ? 'email' : 'phone_no';
    const lookupSql = [
      `SELECT vendor_id FROM ${context.tables.vendors}`,
      `WHERE ${column} = ? AND marketplace_user_id = ? AND is_deleted = 0`,
      'LIMIT 1'
    ].join('\n');
    const lookupValues = [filter.value, Number(marketplaceUserId)];
    const lookup = await runSelectQueryWithValues(lookupSql, lookupValues);
    const vendorId = Number(lookup?.rows?.[0]?.vendor_id || 0);

    if (!vendorId) {
      return {
        empty: true,
        plan: {
          ...plan,
          filters: resolvedFilters
        }
      };
    }

    resolvedFilters.push({
      field: 'customer_id',
      operator: 'eq',
      value: vendorId
    });
  }

  return {
    empty: false,
    plan: {
      ...plan,
      filters: resolvedFilters
    }
  };
}

app.options('/api/order-list-ai', (req, res) => {
  applyCors(req, res);
  return res.status(204).end();
});

app.get('/health', (req, res) => {
  applyCors(req, res);
  return res.json({ ok: true, service: 'yelo-order-ai-service' });
});

app.post('/api/order-list-ai', async (req, res) => {
  if (!assertApiKey(req)) {
    await logStep('error', req, 'order_list_ai_unauthorized');
    return sendJson(req, res, 401, { ok: false, error: 'Unauthorized' });
  }

  try {
    const body = req.body || {};
    const prompt = String(body.prompt || '').trim();
    const page = String(body.page || '').trim();
    const marketplaceUserId = body.marketplaceUserId;
    const userRole = body.userRole;
    const first = body.first;
    const rows = body.rows;

    await logStep('info', req, 'order_list_ai_request_received', {
      prompt,
      page,
      marketplaceUserId,
      userRole,
      first: Number(first || 0),
      rows: Number(rows || 25)
    });

    if (!prompt) return sendJson(req, res, 400, { ok: false, error: 'prompt is required' });
    if (page !== 'dashboard-order-list') return sendJson(req, res, 400, { ok: false, error: 'Unsupported page context.' });
    if (!marketplaceUserId) return sendJson(req, res, 400, { ok: false, error: 'marketplaceUserId is required.' });
    if (String(userRole) !== '2' && String(userRole) !== '8') {
      return sendJson(req, res, 403, { ok: false, error: 'Order-list AI is enabled only for admins and managers in Phase 1.' });
    }

    const llmRuntime = resolveLLMRuntime({ request: req, body });
    await logStep('info', req, 'order_list_ai_runtime_resolved', {
      provider: llmRuntime.provider,
      model: llmRuntime.provider === 'gemini' ? llmRuntime.gemini.model : llmRuntime.ollama.model
    });
    const context = await loadOrderListContext();
    await logStep('info', req, 'order_list_ai_context_loaded', {
      contextName: context.name,
      examples: Array.isArray(context.examples) ? context.examples.length : 0,
      confirmedMappings: Array.isArray(context.learnedMemory?.confirmedMappings) ? context.learnedMemory.confirmedMappings.length : 0
    });
    const planned = await planOrderListPrompt({ prompt, context, llmRuntime });
    await logStep('info', req, 'order_list_ai_planning_completed', {
      ok: planned.ok,
      source: planned.source || null,
      filterCount: Array.isArray(planned.plan?.filters) ? planned.plan.filters.length : 0
    });

    if (!planned.ok) {
      await logStep('info', req, 'order_list_ai_planning_rejected', {
        reason: planned.reason
      });
      return sendJson(req, res, 200, {
        ok: false,
        unsupportedReason: planned.reason,
        summary: planned.reason,
        appliedFilters: {},
        sqlPreview: '',
        rows: [],
        rowCount: 0,
        totalCount: 0
      });
    }

    const resolved = await resolveCustomerReferenceFilters(planned.plan, context, marketplaceUserId);
    await logStep('info', req, 'order_list_ai_customer_resolution_completed', {
      empty: resolved.empty,
      filterCount: Array.isArray(resolved.plan?.filters) ? resolved.plan.filters.length : 0
    });
    if (resolved.empty) {
      await logStep('info', req, 'order_list_ai_no_customer_match');
      return sendJson(req, res, 200, {
        ok: true,
        summary: summarizeAppliedFilters(resolved.plan, context),
        appliedFilters: resolved.plan,
        plannerSource: planned.source || 'planner',
        sqlPreview: '',
        sqlValues: [],
        sqlDebug: '',
        rows: [],
        rowCount: 0,
        totalCount: 0,
        first: Number(first || 0),
        rowsPerPage: Number(rows || 25)
      });
    }

    const query = buildOrderListQuery({
      context,
      plan: resolved.plan,
      requestScope: { marketplaceUserId, userRole },
      pagination: { first, rows }
    });
    await logStep('info', req, 'order_list_ai_query_built', {
      offset: query.offset,
      limit: query.limit,
      whereFilters: resolved.plan.filters
    });

    await logStep('info', req, 'order_list_ai_query_execution_started', {
      sqlDebug: renderDebugSql(query.sql, query.values),
      countSqlDebug: renderDebugSql(query.countSql, query.countValues)
    });
    const [result, countResult] = await Promise.all([
      runSelectQueryWithValues(query.sql, query.values),
      runSelectQueryWithValues(query.countSql, query.countValues)
    ]);

    const totalCount = Number(countResult?.rows?.[0]?.total_count || 0);
    await logStep('info', req, 'order_list_ai_query_execution_completed', {
      rowCount: Array.isArray(result.rows) ? result.rows.length : 0,
      totalCount
    });
    return sendJson(req, res, 200, {
      ok: true,
      summary: summarizeAppliedFilters(resolved.plan, context),
      appliedFilters: resolved.plan,
      plannerSource: planned.source || 'planner',
      sqlPreview: result.sql,
      sqlValues: query.values,
      sqlDebug: renderDebugSql(result.sql, query.values),
      rows: result.rows,
      rowCount: Array.isArray(result.rows) ? result.rows.length : 0,
      totalCount,
      first: query.offset,
      rowsPerPage: query.limit
    });
  } catch (error) {
    await logStep('error', req, 'order_list_ai_failed', {
      message: error?.message || 'unknown error'
    });
    await writeRuntimeLog('error', 'order_list_ai_failed', {
      message: error?.message || 'unknown error',
      stack: error?.stack || null
    });
    return sendJson(req, res, 500, { ok: false, error: error?.message || 'Internal server error' });
  }
});

const port = Number(process.env.PORT || 3010);
app.listen(port, () => {
  console.log(`yelo-order-ai-service listening on http://localhost:${port}`);
});
