import { describe, expect, it } from 'vitest';
import { describeOffer, isPaymentControl, isPaymentRequest, parseOffer } from '../../src/lead/guard.js';

describe('Zahlungsgrenze: Bedienelemente', () => {
  it.each([
    ['Upgrade to Pro'],
    ['Subscribe'],
    ['Pay now'],
    ['Confirm purchase'],
    ['Jetzt kostenpflichtig bestellen'],
    ['Tarif wechseln'],
    ['Start trial'],
    ['Add payment method'],
  ])('erkennt „%s“ als kostenpflichtige Aktion', (text) => {
    expect(isPaymentControl({ text })).toBe(true);
  });

  it.each([['Save'], ['Create API Key'], ['Add'], ['Read the docs'], ['Speichern'], ['Weiter'], ['Deploy'], ['Paywall settings anzeigen']])(
    'lässt „%s“ als gewöhnliche Aktion zu',
    (text) => {
      expect(isPaymentControl({ text })).toBe(false);
    },
  );

  it('erkennt eine unverdächtig beschriftete Schaltfläche am Ziel des Formulars oder Links', () => {
    expect(isPaymentControl({ text: 'Continue', formAction: '/workspace/plans/upgrade' })).toBe(true);
    expect(isPaymentControl({ text: 'Weiter', href: 'https://checkout.stripe.com/c/pay/abc' })).toBe(true);
    expect(isPaymentControl({ text: 'Continue', formAction: '/settings/profile' })).toBe(false);
  });
});

describe('Zahlungsgrenze: Netzwerkanfragen', () => {
  it('weist schreibende Anfragen an Zahlungsdienste und Bestell-Endpunkte ab', () => {
    expect(isPaymentRequest('POST', 'https://api.stripe.com/v1/payment_intents')).toBe(true);
    expect(isPaymentRequest('POST', 'https://anbieter.example/workspace/plans/upgrade')).toBe(true);
    expect(isPaymentRequest('PUT', 'https://anbieter.example/api/subscription')).toBe(true);
    expect(isPaymentRequest('POST', 'https://anbieter.example/billing/checkout?plan=pro')).toBe(true);
  });

  it('lässt lesende Anfragen und gewöhnliche Schreibzugriffe zu', () => {
    expect(isPaymentRequest('GET', 'https://anbieter.example/workspace/plans/upgrade')).toBe(false);
    expect(isPaymentRequest('POST', 'https://anbieter.example/api-keys')).toBe(false);
    expect(isPaymentRequest('POST', 'https://anbieter.example/graphql')).toBe(false);
    expect(isPaymentRequest('POST', 'keine adresse')).toBe(false);
  });
});

describe('Preisangabe aus sichtbarem Text', () => {
  it('liest Betrag, Währung und Intervall', () => {
    expect(parseOffer('Hobby $5 / month')).toEqual({ amount: 5, currency: '$', interval: 'monatlich' });
    expect(parseOffer('Pro 20 USD per month, billed monthly')).toEqual({ amount: 20, currency: 'USD', interval: 'monatlich' });
    expect(parseOffer('Jahrestarif: 1.188,00 € pro Jahr')).toEqual({ amount: 1188, currency: '€', interval: 'jährlich' });
    expect(parseOffer('Einrichtung € 49,90 einmalig')).toEqual({ amount: 49.9, currency: '€', interval: 'einmalig' });
    expect(parseOffer('CHF 1’200 jährlich')?.currency).toBe('CHF');
  });

  it('lässt das Intervall offen, wenn die Seite keines nennt, und erfindet keinen Preis', () => {
    expect(parseOffer('Total: $12.50')).toEqual({ amount: 12.5, currency: '$', interval: null });
    expect(parseOffer('Contact sales for pricing')).toBeNull();
    expect(describeOffer(null)).toBe('Preis nicht sichtbar');
    expect(describeOffer({ amount: 5, currency: '$', interval: 'monatlich' })).toBe('5 $ monatlich');
    expect(describeOffer({ amount: 49.9, currency: '€', interval: null })).toBe('49,90 €');
  });
});
