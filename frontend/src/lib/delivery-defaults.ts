export type DeliveryDefaults = { organization: string; header: string; footer: string };

const key = 'cablesim-formal-document-defaults';

export function deliveryDefaults(): DeliveryDefaults {
  try {
    const stored = JSON.parse(localStorage.getItem(key) || '{}');
    return {
      organization: typeof stored?.organization === 'string' ? stored.organization : '',
      header: typeof stored?.header === 'string' ? stored.header : '',
      footer: typeof stored?.footer === 'string' ? stored.footer : '',
    };
  } catch {
    return { organization: '', header: '', footer: '' };
  }
}

export function saveDeliveryDefaults(value: DeliveryDefaults) {
  localStorage.setItem(key, JSON.stringify(value));
}
