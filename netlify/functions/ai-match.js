// AI-powered matching of unmatched HCP line items to Partlocker inventory
// Uses Claude API to find the best inventory match based on name, price, and date
//
// Two modes:
//   { unmatchedItem, parts }   one item  -> { matchId, matchName, confidence, reason }
//   { unmatchedItems, parts }  many      -> { results: [...], remaining: [ids] }
//
// Batch mode exists because matching one item per click does not scale: a single
// sync can leave 140+ unmatched. It groups items into one Claude call each and
// stops at a time budget, handing back the ids it did not reach so the caller
// can loop — same cursor pattern as hcp-sync, and for the same 26s cap.

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return { statusCode: 500, body: JSON.stringify({ error: 'ANTHROPIC_API_KEY not configured' }) };
  }

  let body;
  try { body = JSON.parse(event.body || '{}'); }
  catch { return { statusCode: 400, body: JSON.stringify({ error: 'Invalid JSON' }) }; }

  const { unmatchedItem, unmatchedItems, parts } = body;
  const batch = Array.isArray(unmatchedItems) ? unmatchedItems.filter(Boolean) : null;
  if ((!unmatchedItem && !batch?.length) || !parts?.length) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Missing unmatchedItem/unmatchedItems or parts' }) };
  }

  // ── Batch mode ────────────────────────────────────────────────────────────
  if (batch?.length) {
    return await runBatch(batch, parts, apiKey);
  }

  const jobDate = unmatchedItem.completedAt ? new Date(unmatchedItem.completedAt).toISOString().slice(0,10) : null;
  const hcpPrice = unmatchedItem.unitPrice ? parseFloat(unmatchedItem.unitPrice) : null;

  const partsList = parts
    .filter(p => p.name)
    .map(p => {
      const partDate = p.createdAt ? new Date(p.createdAt).toISOString().slice(0,10) : null;
      const sameDay = jobDate && partDate && partDate === jobDate ? ' ⭐SAME-DAY' : '';
      const daysDiff = jobDate && partDate ? Math.abs((new Date(jobDate) - new Date(partDate)) / 86400000) : null;
      const nearDate = daysDiff !== null && daysDiff <= 3 && daysDiff > 0 ? ` [±${Math.round(daysDiff)}d]` : '';
      const priceMatch = hcpPrice && p.price && Math.abs(parseFloat(p.price) - hcpPrice) < 0.01 ? ' 💰PRICE-MATCH' : '';
      return `ID:${p.id} | ${p.name}${p.partNumber ? ' | #'+p.partNumber : ''}${p.price ? ' | $'+parseFloat(p.price).toFixed(2) : ''}${p.category ? ' | '+p.category : ''}${p.boxName ? ' | '+p.boxName : ''}${priceMatch}${sameDay||nearDate}`;
    })
    .join('\n');

  const prompt = `You are an expert HVAC parts matcher. Match this Housecall Pro invoice item to the best inventory part.

HCP ITEM:
Name: "${unmatchedItem.itemName}"
Part#: ${unmatchedItem.partNumber && unmatchedItem.partNumber !== '—' ? unmatchedItem.partNumber : 'none'}
Price: ${hcpPrice ? '$' + hcpPrice.toFixed(2) : 'unknown'}
Qty: ${unmatchedItem.quantity}
Job#: ${unmatchedItem.jobNumber} | Tech: ${unmatchedItem.tech || 'unknown'}

INVENTORY (parts marked 💰PRICE-MATCH have the exact same price, ⭐SAME-DAY were added on the same date as the job):
${partsList}

MATCHING RULES — apply in this order:
1. 💰PRICE-MATCH + ⭐SAME-DAY → 95% confidence minimum, almost certainly the match
2. 💰PRICE-MATCH + close name/description → 85%+ confidence
3. 💰PRICE-MATCH alone (if only 1 part at that price) → 80% confidence
4. Name similarity → HVAC techs use many abbreviations and brand names:
   - "Cap 45/5" = "Dual Run Capacitor 45+5 MFD"
   - "Cond Fan Motor" = "Condenser Fan Motor"
   - "TXV" = "Thermostatic Expansion Valve"
   - Partial matches count — match on key specs (size, voltage, amperage, refrigerant type)
5. Part number match → 90%+
6. Same category/type with similar price → 60%+

Be AGGRESSIVE — if price matches OR date is within 3 days AND description is plausibly the same part, suggest it at 70%+.
Only return null if there is genuinely no reasonable match.

Respond with ONLY valid JSON:
{
  "matchId": "the exact part ID from inventory, or null",
  "matchName": "the matched part name, or null",
  "confidence": 0-100,
  "reason": "one sentence: what matched and why (mention price/date if relevant)"
}`;

  try {
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 256,
        messages: [{ role: 'user', content: prompt }]
      })
    });

    if (!resp.ok) {
      const err = await resp.text();
      return { statusCode: 500, body: JSON.stringify({ error: 'Claude API error: ' + err.substring(0, 200) }) };
    }

    const data = await resp.json();
    const text = data.content?.[0]?.text || '{}';

    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return { statusCode: 200, body: JSON.stringify({ matchId: null, confidence: 0, reason: 'No match found' }) };
    }

    const result = JSON.parse(jsonMatch[0]);
    return { statusCode: 200, body: JSON.stringify(result) };

  } catch (err) {
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};

// ── Batch matching ──────────────────────────────────────────────────────────
// The inventory list is the bulk of the prompt, so it is built once and reused
// across groups rather than per item.
function buildPartsList(parts) {
  return parts
    .filter(p => p.name)
    .map(p => `ID:${p.id} | ${p.name}${p.partNumber ? ' | #'+p.partNumber : ''}${p.price ? ' | $'+parseFloat(p.price).toFixed(2) : ''}${p.category ? ' | '+p.category : ''}${p.boxName ? ' | '+p.boxName : ''}`)
    .join('\n');
}

async function runBatch(items, parts, apiKey) {
  const DEADLINE = Date.now() + 20000;   // Netlify caps this function at 26s
  const GROUP = 8;
  const partsList = buildPartsList(parts);
  const results = [];
  const remaining = [];

  for (let i = 0; i < items.length; i += GROUP) {
    if (Date.now() > DEADLINE) {
      items.slice(i).forEach(it => remaining.push(it.id));
      break;
    }
    const group = items.slice(i, i + GROUP);

    const itemLines = group.map(it => {
      const price = it.unitPrice ? parseFloat(it.unitPrice) : null;
      const date  = it.completedAt ? new Date(it.completedAt).toISOString().slice(0,10) : 'unknown';
      return `- id:"${it.id}" | name:"${it.itemName}" | part#:${it.partNumber && it.partNumber !== '\u2014' ? it.partNumber : 'none'} | price:${price ? '$'+price.toFixed(2) : 'unknown'} | qty:${it.quantity} | job:${it.jobNumber} | date:${date}`;
    }).join('\n');

    const prompt = `You are an expert HVAC parts matcher. Match each Housecall Pro invoice item below to the best part in the inventory.

HCP ITEMS TO MATCH:
${itemLines}

INVENTORY:
${partsList}

MATCHING RULES:
1. Exact part number match -> 90%+ confidence
2. Exact price match plus a plausible name -> 85%+
3. Name similarity. HVAC techs abbreviate heavily:
   - "Cap 45/5" = "Dual Run Capacitor 45+5 MFD"
   - "Cond Fan Motor" = "Condenser Fan Motor"
   - "TXV" = "Thermostatic Expansion Valve"
   Match on key specs: size, voltage, amperage, refrigerant type.
4. Same category and a similar price -> 60%+
5. Return matchId null when there is genuinely no reasonable match. Do not force one.

Judge each item independently. An item with no good match is a null, not a stretch.

Respond with ONLY a valid JSON array, one object per item, in the same order:
[{"id":"the id exactly as given","matchId":"inventory part ID or null","matchName":"part name or null","confidence":0-100,"reason":"one short sentence"}]`;

    try {
      const resp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'claude-haiku-4-5-20251001',
          max_tokens: 4096,          // ~8 objects of JSON, with headroom
          messages: [{ role: 'user', content: prompt }]
        })
      });

      if (!resp.ok) {
        const errText = await resp.text();
        // Rate limited or overloaded: hand the rest back rather than losing them
        if (resp.status === 429 || resp.status >= 500) {
          items.slice(i).forEach(it => remaining.push(it.id));
          return {
            statusCode: 200,
            body: JSON.stringify({
              results, remaining,
              rateLimited: resp.status === 429,
              error: `Claude API ${resp.status}`,
              detail: errText.substring(0, 200)
            })
          };
        }
        return { statusCode: 500, body: JSON.stringify({ error: 'Claude API error: ' + errText.substring(0, 200) }) };
      }

      const data = await resp.json();
      const text = data.content?.[0]?.text || '[]';
      const arrMatch = text.match(/\[[\s\S]*\]/);
      const parsed = arrMatch ? JSON.parse(arrMatch[0]) : [];
      const byId = {};
      (Array.isArray(parsed) ? parsed : []).forEach(r => { if (r && r.id) byId[String(r.id)] = r; });

      // Anything the model skipped comes back as an explicit no-match, so the
      // caller always gets one row per item it asked about.
      group.forEach(it => {
        const r = byId[String(it.id)];
        results.push(r ? {
          id: it.id,
          matchId: r.matchId ?? null,
          matchName: r.matchName ?? null,
          confidence: Number(r.confidence) || 0,
          reason: r.reason || ''
        } : { id: it.id, matchId: null, matchName: null, confidence: 0, reason: 'No response for this item' });
      });

    } catch (err) {
      group.forEach(it => results.push({
        id: it.id, matchId: null, matchName: null, confidence: 0,
        reason: 'Error: ' + err.message
      }));
    }
  }

  return { statusCode: 200, body: JSON.stringify({ results, remaining }) };
}
