(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EInvoiceFix = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CONFIG = {
    isPro: false,
    proPriceUsd: 24,
    freeBatchLimit: 1,
    unlockPrefix: 'EINV-PRO-'
  };

  // Synthetic Stripe Invoice API list sample (100% example data, no real PII/keys)
  const SAMPLE_STRIPE_JSON = JSON.stringify({
    object: 'list',
    data: [
      {
        id: 'in_demo_2027_001',
        number: 'INV-2027-0041',
        created: 1798804800,
        due_date: 1800014400,
        currency: 'eur',
        customer_name: 'Beispiel Maschinenbau GmbH',
        customer_email: 'buchhaltung@beispiel-kunde.example',
        customer_address: {
          line1: 'Industriestr. 42',
          postal_code: '80331',
          city: 'Muenchen',
          country: 'DE'
        },
        customer_tax_ids: [{ type: 'eu_vat', value: 'DE298765432' }],
        metadata: { buyer_reference: '991-12345-67' },
        subtotal_excluding_tax: 100000,
        tax: 19001,
        total: 119001,
        lines: {
          data: [
            {
              description: 'Cloud Analytics SaaS — Annual Seat Pack (10 Seats)',
              quantity: 10,
              amount: 100000,
              tax_rates: [{ percentage: 19 }]
            }
          ]
        }
      },
      {
        id: 'in_demo_2027_002',
        number: 'INV-2027-0042',
        created: 1798891200,
        due_date: 1800100800,
        currency: 'eur',
        customer_name: 'Nordlicht Logistik AG',
        customer_email: 'ap@nordlicht.example',
        customer_address: {
          line1: '',
          postal_code: '20095',
          city: 'Hamburg',
          country: 'DE'
        },
        customer_tax_ids: [],
        subtotal_excluding_tax: 45000,
        tax: 8550,
        total: 53550,
        lines: {
          data: [
            {
              description: 'API Usage Tier — January 2027',
              quantity: 1,
              amount: 45000,
              tax_rates: [{ percentage: 19 }]
            }
          ]
        }
      }
    ]
  }, null, 2);

  function xmlEsc(s) {
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  function formatDateISO(tsOrStr) {
    if (!tsOrStr) return '';
    if (typeof tsOrStr === 'number' || /^\d{9,13}$/.test(String(tsOrStr).trim())) {
      const n = Number(tsOrStr);
      const ms = n > 1e12 ? n : n * 1000;
      return new Date(ms).toISOString().slice(0, 10);
    }
    const d = new Date(tsOrStr);
    return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
  }

  function centsToEur(c) {
    return (Math.round(Number(c) || 0) / 100).toFixed(2);
  }

  function parseCSV(text) {
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    const src = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      if (inQuotes) {
        if (ch === '"') {
          if (src[i + 1] === '"') { field += '"'; i++; }
          else inQuotes = false;
        } else field += ch;
      } else {
        if (ch === '"') inQuotes = true;
        else if (ch === ',') { row.push(field.trim()); field = ''; }
        else if (ch === '\n') {
          row.push(field.trim());
          if (row.some(function (x) { return x !== ''; })) rows.push(row);
          row = []; field = '';
        } else field += ch;
      }
    }
    row.push(field.trim());
    if (row.some(function (x) { return x !== ''; })) rows.push(row);
    if (rows.length < 2) return [];
    const headers = rows[0].map(function (h) {
      return h.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    });
    return rows.slice(1).map(function (r) {
      const obj = {};
      headers.forEach(function (h, idx) { obj[h] = r[idx] || ''; });
      return obj;
    });
  }

  function normalizeStripeInput(rawText) {
    const trimmed = String(rawText || '').trim();
    if (!trimmed) return [];

    // Try JSON first
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      const parsed = JSON.parse(trimmed);
      const list = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed.data) ? parsed.data : [parsed]);

      return list.map(function (inv, idx) {
        const linesRaw = (inv.lines && Array.isArray(inv.lines.data))
          ? inv.lines.data
          : (Array.isArray(inv.lines) ? inv.lines : []);

        const lines = linesRaw.length
          ? linesRaw.map(function (l, li) {
              const qty = Number(l.quantity) || 1;
              const lineNetCents = Math.round(Number(l.amount_excluding_tax !== undefined ? l.amount_excluding_tax : l.amount) || 0);
              const vatPct = (l.tax_rates && l.tax_rates[0] && Number.isFinite(Number(l.tax_rates[0].percentage)))
                ? Number(l.tax_rates[0].percentage)
                : 19;
              return {
                id: String(li + 1),
                description: l.description || ('Line item ' + (li + 1)),
                quantity: qty,
                netCents: lineNetCents,
                unitPriceCents: qty > 0 ? Math.round(lineNetCents / qty) : lineNetCents,
                vatPct: vatPct
              };
            })
          : [{
              id: '1',
              description: inv.description || 'Services',
              quantity: 1,
              netCents: Math.round(Number(inv.subtotal_excluding_tax !== undefined ? inv.subtotal_excluding_tax : (inv.subtotal || inv.total || 0))),
              unitPriceCents: Math.round(Number(inv.subtotal_excluding_tax !== undefined ? inv.subtotal_excluding_tax : (inv.subtotal || inv.total || 0))),
              vatPct: 19
            }];

        const addr = inv.customer_address || {};
        const vatEntry = Array.isArray(inv.customer_tax_ids) && inv.customer_tax_ids[0] ? inv.customer_tax_ids[0].value : '';
        const netCents = Math.round(Number(inv.subtotal_excluding_tax !== undefined ? inv.subtotal_excluding_tax : lines.reduce(function (a, l) { return a + l.netCents; }, 0)));
        const taxCents = Math.round(Number(inv.tax !== undefined && inv.tax !== null ? inv.tax : 0));
        const totalCents = Math.round(Number(inv.total !== undefined ? inv.total : (netCents + taxCents)));

        return {
          invoiceNumber: inv.number || inv.id || ('STRIPE-' + (idx + 1)),
          issueDate: formatDateISO(inv.created || Date.now()),
          dueDate: formatDateISO(inv.due_date || ''),
          currency: String(inv.currency || 'eur').toUpperCase(),
          buyerReference: (inv.metadata && (inv.metadata.buyer_reference || inv.metadata.leitweg_id)) || '',
          buyerName: inv.customer_name || '',
          buyerEmail: inv.customer_email || '',
          buyerStreet: addr.line1 || '',
          buyerPostal: addr.postal_code || '',
          buyerCity: addr.city || '',
          buyerCountry: String(addr.country || 'DE').toUpperCase(),
          buyerVatId: vatEntry,
          netCents: netCents,
          taxCents: taxCents,
          totalCents: totalCents,
          lines: lines
        };
      });
    }

    // Fallback: Stripe Dashboard Invoice CSV
    const rows = parseCSV(trimmed);
    return rows.map(function (r, idx) {
      const toCents = function (v) {
        const n = parseFloat(String(v || '0').replace(/[^0-9.\-]/g, ''));
        return Number.isFinite(n) ? Math.round(n * 100) : 0;
      };
      const totalCents = toCents(r.total || r.amount_due || r.amount_paid);
      const taxCents = toCents(r.tax || r.tax_amount);
      const netCents = r.subtotal_excluding_tax || r.subtotal
        ? toCents(r.subtotal_excluding_tax || r.subtotal)
        : Math.max(0, totalCents - taxCents);
      const vatPct = netCents > 0 ? Math.round((taxCents / netCents) * 100) : 19;

      return {
        invoiceNumber: r.number || r.invoice_number || r.id || ('CSV-' + (idx + 1)),
        issueDate: formatDateISO(r.date_utc || r.created_utc || r.created || r.date || Date.now()),
        dueDate: formatDateISO(r.due_date_utc || r.due_date || ''),
        currency: String(r.currency || 'EUR').toUpperCase(),
        buyerReference: r.buyer_reference || r.leitweg_id || '',
        buyerName: r.customer_name || r.customer || '',
        buyerEmail: r.customer_email || '',
        buyerStreet: r.customer_address_line1 || r.street || '',
        buyerPostal: r.customer_address_postal_code || r.postal_code || '',
        buyerCity: r.customer_address_city || r.city || '',
        buyerCountry: String(r.customer_address_country || r.country || 'DE').toUpperCase(),
        buyerVatId: r.customer_tax_id || r.buyer_vat_id || '',
        netCents: netCents,
        taxCents: taxCents,
        totalCents: totalCents,
        lines: [{
          id: '1',
          description: r.description || 'Stripe Invoice Line',
          quantity: 1,
          netCents: netCents,
          unitPriceCents: netCents,
          vatPct: vatPct
        }]
      };
    });
  }

  function precheckInvoice(inv, seller) {
    const issues = [];
    const req = function (cond, severity, code, msg) {
      if (!cond) issues.push({ severity: severity, code: code, message: msg });
    };

    req(!!inv.invoiceNumber, 'ERROR', 'BT-1', 'Missing Invoice Number (BT-1).');
    req(/^\d{4}-\d{2}-\d{2}$/.test(inv.issueDate), 'ERROR', 'BT-2', 'Missing or invalid Issue Date YYYY-MM-DD (BT-2).');
    req(/^[A-Z]{3}$/.test(inv.currency), 'ERROR', 'BT-5', 'Missing 3-letter ISO Currency Code (BT-5).');
    req(!!inv.buyerReference, 'WARN', 'BT-10', 'Missing Buyer Reference / Leitweg-ID (BT-10); XRechnung requires BT-10 (defaulting to "NON-B2G" in XML preview if blank).');

    req(!!seller.name, 'ERROR', 'BT-27', 'Missing Seller Legal Name (BT-27).');
    req(!!seller.vatId, 'ERROR', 'BT-31', 'Missing Seller German VAT ID / USt-IdNr or Steuernummer (BT-31/BT-32).');
    req(!!seller.street && !!seller.postal && !!seller.city, 'ERROR', 'BT-35', 'Incomplete Seller Postal Address (BT-35..BT-38).');
    req(!!seller.email, 'ERROR', 'BT-34', 'Missing Seller Electronic Address / Email (BT-34).');
    req(!!seller.contactName && !!seller.contactPhone, 'WARN', 'BT-41', 'XRechnung expects Seller Contact Name & Phone (BG-6 / BT-41..43).');
    req(!!seller.iban, 'WARN', 'BT-84', 'Missing Seller IBAN for SEPA Credit Transfer PaymentMeans (BT-84).');

    req(!!inv.buyerName, 'ERROR', 'BT-44', 'Missing Buyer Name (BT-44).');
    req(!!inv.buyerStreet && !!inv.buyerPostal && !!inv.buyerCity, 'ERROR', 'BT-50', 'Incomplete Buyer Postal Address (BT-50..BT-53) — Stripe invoices often omit street address.');
    req(!!inv.buyerEmail, 'WARN', 'BT-49', 'Missing Buyer Electronic Address / Email (BT-49).');

    // Integer-cent arithmetic & rounding checks
    const sumLineNet = inv.lines.reduce(function (a, l) { return a + l.netCents; }, 0);
    const lineDiff = inv.netCents - sumLineNet;
    if (lineDiff !== 0) {
      issues.push({
        severity: 'ERROR',
        code: 'BR-CO-10',
        message: 'Line-item net sum (' + centsToEur(sumLineNet) + ') differs from invoice net subtotal (' + centsToEur(inv.netCents) + ') by ' + centsToEur(lineDiff) + ' ' + inv.currency + '.'
      });
    }

    const primaryVatPct = inv.lines[0] ? inv.lines[0].vatPct : 19;
    const expectedTax = Math.round(sumLineNet * (primaryVatPct / 100));
    const taxRoundingDiff = inv.taxCents - expectedTax;
    if (taxRoundingDiff !== 0) {
      issues.push({
        severity: 'WARN',
        code: 'ROUND-TAX',
        message: 'Tax rounding drift detected: Stripe tax (' + centsToEur(inv.taxCents) + ') vs. ' + primaryVatPct + '% of net (' + centsToEur(expectedTax) + ') differs by ' + centsToEur(taxRoundingDiff) + ' ' + inv.currency + '.'
      });
    }

    const totalDiff = inv.totalCents - (sumLineNet + inv.taxCents);
    if (totalDiff !== 0) {
      issues.push({
        severity: 'ERROR',
        code: 'BR-CO-15',
        message: 'Invoice gross total (' + centsToEur(inv.totalCents) + ') != sum(lines) + tax (' + centsToEur(sumLineNet + inv.taxCents) + '); delta = ' + centsToEur(totalDiff) + ' ' + inv.currency + '.'
      });
    }

    const errors = issues.filter(function (i) { return i.severity === 'ERROR'; }).length;
    const warns = issues.filter(function (i) { return i.severity === 'WARN'; }).length;
    return {
      status: errors > 0 ? 'ERROR' : (warns > 0 ? 'WARN' : 'OK'),
      errors: errors,
      warns: warns,
      sumLineNetCents: sumLineNet,
      expectedTaxCents: expectedTax,
      taxRoundingDiffCents: taxRoundingDiff,
      totalDiffCents: totalDiff,
      issues: issues
    };
  }

  function generateXRechnungXML(inv, seller, opts) {
    const reconcileTax = !!(opts && opts.reconcileTaxRounding);
    const sumLineNet = inv.lines.reduce(function (a, l) { return a + l.netCents; }, 0);
    const primaryVatPct = inv.lines[0] ? inv.lines[0].vatPct : 19;
    const vatCategory = primaryVatPct > 0 ? 'S' : 'Z';
    const taxCents = reconcileTax ? Math.round(sumLineNet * (primaryVatPct / 100)) : inv.taxCents;
    const grossCents = sumLineNet + taxCents;
    const buyerRef = inv.buyerReference || 'NON-B2G';

    const linesXml = inv.lines.map(function (l) {
      const cat = l.vatPct > 0 ? 'S' : 'Z';
      return [
        '  <cac:InvoiceLine>',
        '    <cbc:ID>' + xmlEsc(l.id) + '</cbc:ID>',
        '    <cbc:InvoicedQuantity unitCode="C62">' + xmlEsc(l.quantity) + '</cbc:InvoicedQuantity>',
        '    <cbc:LineExtensionAmount currencyID="' + xmlEsc(inv.currency) + '">' + centsToEur(l.netCents) + '</cbc:LineExtensionAmount>',
        '    <cac:Item>',
        '      <cbc:Name>' + xmlEsc(l.description) + '</cbc:Name>',
        '      <cac:ClassifiedTaxCategory>',
        '        <cbc:ID>' + cat + '</cbc:ID>',
        '        <cbc:Percent>' + xmlEsc(l.vatPct) + '</cbc:Percent>',
        '        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>',
        '      </cac:ClassifiedTaxCategory>',
        '    </cac:Item>',
        '    <cac:Price>',
        '      <cbc:PriceAmount currencyID="' + xmlEsc(inv.currency) + '">' + centsToEur(l.unitPriceCents) + '</cbc:PriceAmount>',
        '    </cac:Price>',
        '  </cac:InvoiceLine>'
      ].join('\n');
    }).join('\n');

    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<ubl:Invoice xmlns:ubl="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"',
      '  xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"',
      '  xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">',
      '  <cbc:CustomizationID>urn:cen.eu:en16931:2017#compliant#urn:xeinkauf.de:kosit:xrechnung_3.0</cbc:CustomizationID>',
      '  <cbc:ProfileID>urn:fdc:peppol.eu:2017:poacc:billing:01:1.0</cbc:ProfileID>',
      '  <cbc:ID>' + xmlEsc(inv.invoiceNumber) + '</cbc:ID>',
      '  <cbc:IssueDate>' + xmlEsc(inv.issueDate) + '</cbc:IssueDate>',
      inv.dueDate ? ('  <cbc:DueDate>' + xmlEsc(inv.dueDate) + '</cbc:DueDate>') : '',
      '  <cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode>',
      '  <cbc:DocumentCurrencyCode>' + xmlEsc(inv.currency) + '</cbc:DocumentCurrencyCode>',
      '  <cbc:BuyerReference>' + xmlEsc(buyerRef) + '</cbc:BuyerReference>',
      '  <cac:AccountingSupplierParty>',
      '    <cac:Party>',
      '      <cbc:EndpointID schemeID="EM">' + xmlEsc(seller.email || 'billing@example.invalid') + '</cbc:EndpointID>',
      '      <cac:PostalAddress>',
      '        <cbc:StreetName>' + xmlEsc(seller.street) + '</cbc:StreetName>',
      '        <cbc:CityName>' + xmlEsc(seller.city) + '</cbc:CityName>',
      '        <cbc:PostalZone>' + xmlEsc(seller.postal) + '</cbc:PostalZone>',
      '        <cac:Country><cbc:IdentificationCode>' + xmlEsc(seller.country || 'DE') + '</cbc:IdentificationCode></cac:Country>',
      '      </cac:PostalAddress>',
      '      <cac:PartyTaxScheme>',
      '        <cbc:CompanyID>' + xmlEsc(seller.vatId) + '</cbc:CompanyID>',
      '        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>',
      '      </cac:PartyTaxScheme>',
      '      <cac:PartyLegalEntity>',
      '        <cbc:RegistrationName>' + xmlEsc(seller.name) + '</cbc:RegistrationName>',
      '      </cac:PartyLegalEntity>',
      '      <cac:Contact>',
      '        <cbc:Name>' + xmlEsc(seller.contactName || seller.name) + '</cbc:Name>',
      '        <cbc:Telephone>' + xmlEsc(seller.contactPhone || '') + '</cbc:Telephone>',
      '        <cbc:ElectronicMail>' + xmlEsc(seller.email || '') + '</cbc:ElectronicMail>',
      '      </cac:Contact>',
      '    </cac:Party>',
      '  </cac:AccountingSupplierParty>',
      '  <cac:AccountingCustomerParty>',
      '    <cac:Party>',
      '      <cbc:EndpointID schemeID="EM">' + xmlEsc(inv.buyerEmail || 'ap@example.invalid') + '</cbc:EndpointID>',
      '      <cac:PostalAddress>',
      '        <cbc:StreetName>' + xmlEsc(inv.buyerStreet) + '</cbc:StreetName>',
      '        <cbc:CityName>' + xmlEsc(inv.buyerCity) + '</cbc:CityName>',
      '        <cbc:PostalZone>' + xmlEsc(inv.buyerPostal) + '</cbc:PostalZone>',
      '        <cac:Country><cbc:IdentificationCode>' + xmlEsc(inv.buyerCountry || 'DE') + '</cbc:IdentificationCode></cac:Country>',
      '      </cac:PostalAddress>',
      inv.buyerVatId ? ('      <cac:PartyTaxScheme><cbc:CompanyID>' + xmlEsc(inv.buyerVatId) + '</cbc:CompanyID><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:PartyTaxScheme>') : '',
      '      <cac:PartyLegalEntity>',
      '        <cbc:RegistrationName>' + xmlEsc(inv.buyerName) + '</cbc:RegistrationName>',
      '      </cac:PartyLegalEntity>',
      '    </cac:Party>',
      '  </cac:AccountingCustomerParty>',
      '  <cac:PaymentMeans>',
      '    <cbc:PaymentMeansCode>58</cbc:PaymentMeansCode>',
      seller.iban ? ('    <cac:PayeeFinancialAccount><cbc:ID>' + xmlEsc(seller.iban) + '</cbc:ID></cac:PayeeFinancialAccount>') : '',
      '  </cac:PaymentMeans>',
      '  <cac:TaxTotal>',
      '    <cbc:TaxAmount currencyID="' + xmlEsc(inv.currency) + '">' + centsToEur(taxCents) + '</cbc:TaxAmount>',
      '    <cac:TaxSubtotal>',
      '      <cbc:TaxableAmount currencyID="' + xmlEsc(inv.currency) + '">' + centsToEur(sumLineNet) + '</cbc:TaxableAmount>',
      '      <cbc:TaxAmount currencyID="' + xmlEsc(inv.currency) + '">' + centsToEur(taxCents) + '</cbc:TaxAmount>',
      '      <cac:TaxCategory>',
      '        <cbc:ID>' + vatCategory + '</cbc:ID>',
      '        <cbc:Percent>' + xmlEsc(primaryVatPct) + '</cbc:Percent>',
      '        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>',
      '      </cac:TaxCategory>',
      '    </cac:TaxSubtotal>',
      '  </cac:TaxTotal>',
      '  <cac:LegalMonetaryTotal>',
      '    <cbc:LineExtensionAmount currencyID="' + xmlEsc(inv.currency) + '">' + centsToEur(sumLineNet) + '</cbc:LineExtensionAmount>',
      '    <cbc:TaxExclusiveAmount currencyID="' + xmlEsc(inv.currency) + '">' + centsToEur(sumLineNet) + '</cbc:TaxExclusiveAmount>',
      '    <cbc:TaxInclusiveAmount currencyID="' + xmlEsc(inv.currency) + '">' + centsToEur(grossCents) + '</cbc:TaxInclusiveAmount>',
      '    <cbc:PayableAmount currencyID="' + xmlEsc(inv.currency) + '">' + centsToEur(grossCents) + '</cbc:PayableAmount>',
      '  </cac:LegalMonetaryTotal>',
      linesXml,
      '</ubl:Invoice>'
    ].filter(Boolean).join('\n');
  }

  // Zero-dependency pure JS uncompressed ZIP builder for Pro offline batch XML export
  function crc32(bytes) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) {
      crc ^= bytes[i];
      for (let j = 0; j < 8; j++) {
        crc = (crc >>> 1) ^ (0xEDB88320 & (-(crc & 1)));
      }
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  function buildStoredZip(entries) {
    const encoder = new TextEncoder();
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    entries.forEach(function (entry) {
      const nameBytes = encoder.encode(entry.name);
      const dataBytes = encoder.encode(entry.content);
      const crc = crc32(dataBytes);

      const lh = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(lh.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(8, 0, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, dataBytes.length, true);
      lv.setUint32(22, dataBytes.length, true);
      lv.setUint16(26, nameBytes.length, true);
      lh.set(nameBytes, 30);
      localParts.push(lh, dataBytes);

      const ch = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(ch.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(10, 0, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, dataBytes.length, true);
      cv.setUint32(24, dataBytes.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint32(42, offset, true);
      ch.set(nameBytes, 46);
      centralParts.push(ch);

      offset += lh.length + dataBytes.length;
    });

    const cdSize = centralParts.reduce(function (a, b) { return a + b.length; }, 0);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, offset, true);

    const totalLen = offset + cdSize + eocd.length;
    const out = new Uint8Array(totalLen);
    let pos = 0;
    localParts.forEach(function (p) { out.set(p, pos); pos += p.length; });
    centralParts.forEach(function (p) { out.set(p, pos); pos += p.length; });
    out.set(eocd, pos);
    return out;
  }

  function buildAuditCsv(results) {
    const esc = function (v) {
      const s = String(v === undefined || v === null ? '' : v);
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const lines = ['invoice_number,issue_date,buyer_name,currency,net,tax,total,precheck_status,errors,warnings,issues'];
    results.forEach(function (r) {
      lines.push([
        r.invoice.invoiceNumber,
        r.invoice.issueDate,
        r.invoice.buyerName,
        r.invoice.currency,
        centsToEur(r.invoice.netCents),
        centsToEur(r.invoice.taxCents),
        centsToEur(r.invoice.totalCents),
        r.check.status,
        r.check.errors,
        r.check.warns,
        r.check.issues.map(function (i) { return '[' + i.code + '] ' + i.message; }).join(' | ')
      ].map(esc).join(','));
    });
    return lines.join('\n');
  }


  return {
    CONFIG: CONFIG,
    SAMPLE_STRIPE_JSON: SAMPLE_STRIPE_JSON,
    normalizeStripeInput: normalizeStripeInput,
    precheckInvoice: precheckInvoice,
    generateXRechnungXML: generateXRechnungXML,
    buildStoredZip: buildStoredZip,
    buildAuditCsv: buildAuditCsv
  };
});

// Browser UI binding
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.addEventListener('DOMContentLoaded', function () {
    const api = window.EInvoiceFix;
    if (!api) return;

    const $ = function (id) { return document.getElementById(id); };
    let unlocked = (typeof window !== "undefined" && !!window.EINVOICE_FIX_CONFIG && window.EINVOICE_FIX_CONFIG.offlinePro === true);
    let lastResults = [];

    function getSeller() {
      return {
        name: $('sName').value.trim(),
        vatId: $('sVat').value.trim(),
        street: $('sStreet').value.trim(),
        postal: $('sPostal').value.trim(),
        city: $('sCity').value.trim(),
        country: $('sCountry').value.trim().toUpperCase() || 'DE',
        email: $('sEmail').value.trim(),
        contactName: $('sContact').value.trim(),
        contactPhone: $('sPhone').value.trim(),
        iban: $('sIban').value.trim()
      };
    }

    function saveSeller() {
      try { localStorage.setItem('einvoicefix_seller', JSON.stringify(getSeller())); } catch (e) {}
    }

    function loadSeller() {
      try {
        const raw = localStorage.getItem('einvoicefix_seller');
        if (!raw) return;
        const s = JSON.parse(raw);
        if (s.name) $('sName').value = s.name;
        if (s.vatId) $('sVat').value = s.vatId;
        if (s.street) $('sStreet').value = s.street;
        if (s.postal) $('sPostal').value = s.postal;
        if (s.city) $('sCity').value = s.city;
        if (s.country) $('sCountry').value = s.country;
        if (s.email) $('sEmail').value = s.email;
        if (s.contactName) $('sContact').value = s.contactName;
        if (s.contactPhone) $('sPhone').value = s.contactPhone;
        if (s.iban) $('sIban').value = s.iban;
      } catch (e) {}
    }

    function runConvert() {
      saveSeller();
      const raw = $('stripeInput').value.trim();
      if (!raw) return;
      let invoices = [];
      try {
        invoices = api.normalizeStripeInput(raw);
      } catch (err) {
        alert('Could not parse Stripe JSON or CSV: ' + err.message);
        return;
      }
      const seller = getSeller();
      const reconcile = $('optReconcile').checked;
      lastResults = invoices.map(function (inv) {
        const check = api.precheckInvoice(inv, seller);
        const xml = api.generateXRechnungXML(inv, seller, { reconcileTaxRounding: reconcile });
        return { invoice: inv, check: check, xml: xml };
      });

      const errCount = lastResults.reduce(function (a, r) { return a + r.check.errors; }, 0);
      const warnCount = lastResults.reduce(function (a, r) { return a + r.check.warns; }, 0);
      const driftCount = lastResults.filter(function (r) { return r.check.taxRoundingDiffCents !== 0 || r.check.totalDiffCents !== 0; }).length;

      $('statCount').textContent = lastResults.length;
      $('statErrors').textContent = errCount;
      $('statWarns').textContent = warnCount;
      $('statDrift').textContent = driftCount;

      const tbody = $('resultsBody');
      tbody.innerHTML = '';
      lastResults.forEach(function (r, idx) {
        const tr = document.createElement('tr');
        const issueHtml = r.check.issues.length
          ? r.check.issues.map(function (i) { return '<div><code>' + i.code + '</code> ' + i.message + '</div>'; }).join('')
          : '<span style="color:#34d399">No missing fields or arithmetic drift detected in pre-check.</span>';
        tr.innerHTML =
          '<td><strong>' + r.invoice.invoiceNumber + '</strong><br><span style="font-size:11px;color:#9fb0d6">' + r.invoice.issueDate + '</span></td>' +
          '<td>' + (r.invoice.buyerName || '(missing)') + '</td>' +
          '<td>' + (r.invoice.totalCents / 100).toFixed(2) + ' ' + r.invoice.currency + '</td>' +
          '<td><span class="pill ' + r.check.status + '">' + r.check.status + '</span></td>' +
          '<td>' + issueHtml + '</td>' +
          '<td><button type="button" data-dl="' + idx + '">Download XML</button></td>';
        tbody.appendChild(tr);
      });

      tbody.querySelectorAll('button[data-dl]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          const i = parseInt(btn.getAttribute('data-dl'), 10);
          if (!unlocked && i >= api.CONFIG.freeBatchLimit) {
            alert('Free mode downloads 1 invoice XML at a time. Unlock EInvoiceFix Pro ($24) for unlimited batch ZIP exports.');
            return;
          }
          const item = lastResults[i];
          downloadBlob('xrechnung-' + item.invoice.invoiceNumber.replace(/[^a-zA-Z0-9_-]/g, '_') + '.xml', new Blob([item.xml], { type: 'application/xml;charset=utf-8' }));
        });
      });

      if (lastResults[0]) {
        $('xmlPreview').textContent = lastResults[0].xml;
      }
    }

    function downloadBlob(name, blob) {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }

    $('btnSample').addEventListener('click', function () {
      $('stripeInput').value = api.SAMPLE_STRIPE_JSON;
      runConvert();
    });
    $('btnConvert').addEventListener('click', runConvert);
    $('optReconcile').addEventListener('change', runConvert);

    $('fileInput').addEventListener('change', function () {
      const f = this.files && this.files[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = function () {
        $('stripeInput').value = String(reader.result || '');
        runConvert();
      };
      reader.readAsText(f);
    });

    $('btnBatchZip').addEventListener('click', function () {
      if (!lastResults.length) runConvert();
      if (!lastResults.length) return;
      if (!unlocked && lastResults.length > api.CONFIG.freeBatchLimit) {
        alert('Batch ZIP export for multiple invoices requires EInvoiceFix Pro ($24).');
        return;
      }
      const entries = lastResults.map(function (r) {
        return {
          name: 'xrechnung-' + r.invoice.invoiceNumber.replace(/[^a-zA-Z0-9_-]/g, '_') + '.xml',
          content: r.xml
        };
      });
      entries.push({ name: 'precheck-audit.csv', content: api.buildAuditCsv(lastResults) });
      const zipBytes = api.buildStoredZip(entries);
      downloadBlob('einvoicefix-xrechnung-batch.zip', new Blob([zipBytes], { type: 'application/zip' }));
    });

    $('btnAuditCsv').addEventListener('click', function () {
      if (!lastResults.length) runConvert();
      if (!lastResults.length) return;
      downloadBlob('einvoicefix-precheck-audit.csv', new Blob([api.buildAuditCsv(lastResults)], { type: 'text/csv;charset=utf-8' }));
    });



    loadSeller();
  });
}

;(function () {
  function renderProPurchase() {
    var cfg = window.EINVOICE_FIX_CONFIG || {};
    var box = document.getElementById("pro-purchase");
    if (!box) return;
    var price = cfg.proPriceLabel || ("$" + (cfg.proPriceUsd || cfg.priceUsd));
    if (!/one[ -]?time/i.test(price)) price += " one-time";
    document.getElementById("pro-purchase-price").textContent = price;
    var target = document.getElementById("pro-checkout");
    target.textContent = "";
    var url = typeof cfg.checkoutUrl === "string" ? cfg.checkoutUrl.trim() : "";
    if (url && /^https:\/\//i.test(url)) {
      var link = document.createElement("a");
      link.id = "pro-get-link";
      link.className = "btn";
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "Get Pro";
      target.appendChild(link);
    } else {
      target.textContent = "Coming soon on SellApp";
    }
    if (cfg.offlinePro === true) {
      target.textContent = "You are using the Pro offline package.";
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", renderProPurchase);
  else renderProPurchase();
})();
