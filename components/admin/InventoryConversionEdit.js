import { useEffect, useState } from 'react';

export default function InventoryConversionEdit({ edit, restaurantId, ingredients, request, onClose, onSaved }) {
  const [ingredientId, setIngredientId] = useState(edit.invoiceLine ? '' : edit.ingredientId);
  const [unit, setUnit] = useState('');
  const [evidence, setEvidence] = useState('');
  const [preview, setPreview] = useState(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const relink = Boolean(edit.invoiceLine);

  useEffect(() => {
    setPreview(null);
    setMessage('');
  }, [ingredientId, unit]);

  async function submit(action) {
    setBusy(true);
    setMessage('');
    try {
      const result = await request('/api/admin/inventory-edits', {
        action, restaurantId, ingredientId, invoiceLine: edit.invoiceLine ?? null, unit,
        expected: preview?.token, evidence,
      });
      if (action === 'apply') await onSaved(result);
      else setPreview(result);
    } catch (error) {
      setMessage(error.message);
      if (action === 'apply') setPreview(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="om-card" aria-label={relink ? 'Re-link invoice line' : 'Change tracking unit'}
      style={{ padding: 16, marginBottom: 16 }}>
      <strong>{relink ? 'Re-link invoice line' : 'Change tracking unit'} · {edit.name}</strong>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, margin: '8px 0' }}>
        {relink ? (
          <select aria-label="Destination ingredient" className="om-field" value={ingredientId}
            disabled={busy} onChange={event => setIngredientId(event.target.value)}>
            <option value="">Choose destination ingredient</option>
            {ingredients.filter(item => item.id !== edit.ingredientId).map(item => (
              <option key={item.id} value={item.id}>{item.name} · {item.unit}</option>
            ))}
          </select>
        ) : (
          <input aria-label="New tracking unit" placeholder="New unit, e.g. oz" className="om-field"
            value={unit} disabled={busy} onChange={event => setUnit(event.target.value)} />
        )}
        <button type="button" className="om-btn" disabled={busy || !ingredientId || (!relink && !unit.trim())}
          onClick={() => submit('preview')}>Preview</button>
        <button type="button" className="om-btn" disabled={busy} onClick={onClose}>Close</button>
      </div>
      {message && <p role="alert">{message}</p>}
      {preview?.blockers.length > 0 && <ul>{preview.blockers.map(reason => <li key={reason}>{reason}</li>)}</ul>}
      {preview?.before && (
        <>
          {relink ? (
            <p>{preview.before.quantity} {preview.before.unit} · {preview.before.linkedTo || 'Unlinked'} → {preview.after.linkedTo} ({preview.after.trackingUnit})</p>
          ) : (
            <p>1 {preview.before.unit} = {preview.after.factor} {preview.after.unit} ·
              {' '}{preview.before.recipes} recipe lines · {preview.before.counts} counts · {preview.before.rules} POS rules ·
              {' '}{preview.after.purchases} invoice lines checked · {preview.after.batches} on-hand batches ·
              {' '}last price {preview.before.lastPrice ?? 'none'} → {preview.after.lastPrice ?? 'none'}</p>
          )}
          {preview.note && <p>{preview.note}</p>}
          {preview.factorEvidence && <p>{preview.factorEvidence}</p>}
          {preview.details?.length > 0 && (
            <details>
              <summary>Dependent quantities and factors</summary>
              <ul>{preview.details.map(row => (
                <li key={row.id}>
                  {row.label} {row.id} · {row.before.join(' ')} → {row.after.join(' ')}
                </li>
              ))}</ul>
            </details>
          )}
          {!preview.blockers.length && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              <input aria-label="Edit evidence" placeholder="Enter the evidence you checked" className="om-field"
                value={evidence} disabled={busy} onChange={event => setEvidence(event.target.value)} />
              <button type="button" className="om-pri" disabled={busy || !evidence.trim()}
                onClick={() => submit('apply')}>{relink ? 'Apply re-link' : 'Apply tracking-unit change'}</button>
            </div>
          )}
        </>
      )}
    </section>
  );
}