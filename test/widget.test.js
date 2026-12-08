import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateWidgetContent } from '@gladysassistant/integration-sdk';
import {
  buildConsumptionPoints,
  buildStockPoints,
  buildUnknownStockContent,
  buildWidgetContent,
  readChartDays,
  readChartView,
  stockColor,
} from '../src/widget.js';
import { computeStats, createLedger, recordMovement } from '../src/ledger.js';
import { DEFAULTS } from '../src/constants.js';
import { NOW, buildLedger, daysAgo } from './helpers/fixtures.js';

const config = { ...DEFAULTS };

/**
 * @description Build the widget content of a ledger.
 * @param {object} ledger - The ledger.
 * @param {object} [options] - Settings and language.
 * @returns {object} The widget content.
 */
function contentOf(ledger, { settings = {}, language = 'fr', overrides = {}, stockName } = {}) {
  const fullConfig = { ...config, ...overrides };
  return buildWidgetContent({
    ledger,
    stats: computeStats(ledger, NOW, fullConfig),
    config: fullConfig,
    settings,
    language,
    stockName,
    now: NOW,
  });
}

const byType = (content, type) => content.components.filter((component) => component.type === type);

const SEASON = buildLedger([
  [40, 'delivery', 66],
  [30, 'consumption', 10],
  [20, 'delivery', 66],
  [10, 'consumption', 14],
  [5, 'consumption', 7],
  [1, 'consumption', 7],
]);

test('widget: a full content fits the core vocabulary and budget exactly', () => {
  ['fr', 'en'].forEach((language) => {
    const content = contentOf(SEASON, { language });
    assert.deepEqual(validateWidgetContent(content), [], language);
  });
});

test('widget: the empty state explains how to start, with the add buttons', () => {
  const content = contentOf(createLedger());
  assert.deepEqual(validateWidgetContent(content), []);
  assert.equal(content.components[0].type, 'text');
  assert.match(content.components[0].text, /Corriger le stock/);
  const [bag, pallet] = byType(content, 'button');
  assert.equal(bag.label, 'Ajouter sac(s)');
  assert.equal(bag.action.key, 'add_bag');
  assert.deepEqual(bag.action.params, { bags: 1 });
  assert.equal(pallet.action.key, 'delivery');
  assert.deepEqual(pallet.action.params, { bags: DEFAULTS.palletSize });
  assert.equal(pallet.action.confirm, true);
});

test('widget: the tiles show the stock and the autonomy', () => {
  const content = contentOf(SEASON);
  const [stock, autonomy] = byType(content, 'value');
  assert.equal(stock.value, 94);
  assert.equal(stock.unit, 'sacs');
  assert.equal(stock.color, 'success');
  assert.equal(autonomy.value, 47);
});

test('widget: four buttons, one per kind of movement, in that order', () => {
  const content = contentOf(SEASON, { language: 'en' });
  assert.deepEqual(
    byType(content, 'button').map((button) => [button.label, button.action.key]),
    [
      ['Remove bag(s)', 'consume'],
      ['Add bag(s)', 'add_bag'],
      ['Pallet delivered', 'delivery'],
      ['Undo', 'undo'],
    ],
  );
  assert.deepEqual(
    byType(content, 'button').find((button) => button.action.key === 'add_bag').action.params,
    { bags: 1 },
  );
  // All secondary: the core draws a primary button's icon too dark.
  assert.deepEqual(
    byType(content, 'button').map((button) => button.style),
    ['secondary', 'secondary', 'secondary', 'secondary'],
  );
  // The arrows tell which way the stock goes.
  assert.deepEqual(
    byType(content, 'button').map((button) => button.icon),
    ['arrow-down-circle', 'arrow-up-circle', 'truck', 'rotate-ccw'],
  );
});

test('widget: unknown figures are never shown as 0', () => {
  const content = contentOf(buildLedger([[0.2, 'delivery', 66]]), { language: 'en' });
  const [, autonomy] = byType(content, 'value');
  assert.equal(autonomy.value, '—');
  const rate = byType(content, 'status')[0].items.find((item) => item.label === 'Per day');
  assert.equal(rate.value, 'Waiting for usage');
  assert.deepEqual(validateWidgetContent(content), []);
});

test('widget: the daily rate is a status row', () => {
  const status = (ledger) =>
    byType(contentOf(ledger), 'status')[0].items.find((item) => item.label === 'Par jour');
  assert.equal(status(SEASON).value, '2 sac/j');
  assert.equal(
    status(
      buildLedger([
        [30, 'delivery', 66],
        [29, 'consumption', 1],
      ]),
    ).value,
    'Aucune conso',
  );
});

test('widget: a low stock turns orange, adds a reminder, and still fits the budget', () => {
  const content = contentOf(
    buildLedger([
      [5, 'delivery', 20],
      [1, 'consumption', 12],
    ]),
  );
  assert.equal(byType(content, 'value')[0].color, 'warning');
  const [reminder] = byType(content, 'status')[0].items;
  assert.equal(reminder.label, 'Stock bas');
  assert.equal(reminder.color, 'warning');
  // The worst case: every status row and the four buttons.
  assert.equal(byType(content, 'button').length, 4);
  assert.deepEqual(validateWidgetContent(content), []);
});

test('widget: an empty stock is red and has no "Remove bag(s)" button', () => {
  const content = contentOf(
    buildLedger([
      [5, 'delivery', 2],
      [1, 'consumption', 2],
    ]),
  );
  assert.equal(byType(content, 'value')[0].color, 'danger');
  const keys = byType(content, 'button').map((button) => button.action.key);
  assert.deepEqual(keys, ['add_bag', 'delivery', 'undo']);
  assert.deepEqual(validateWidgetContent(content), []);
});

test('widget: the buttons can be hidden for a wall display', () => {
  const content = contentOf(SEASON, { settings: { show_buttons: false } });
  assert.deepEqual(byType(content, 'button'), []);
});

test('widget: the delivery button adds the configured pallet size', () => {
  const content = contentOf(SEASON, { overrides: { palletSize: 72 } });
  const delivery = byType(content, 'button').find((button) => button.action.key === 'delivery');
  assert.deepEqual(delivery.action.params, { bags: 72 });
});

test('widget: the delivery button opens a form with the bags and the price', () => {
  const delivery = (ledger, overrides) =>
    byType(contentOf(ledger, { overrides }), 'button').find(
      (button) => button.action.key === 'delivery',
    ).action;
  const action = delivery(SEASON, { palletSize: 72 });
  // Kept for a Gladys without action forms, which drops `fields`.
  assert.deepEqual(action.params, { bags: 72 });
  assert.equal(action.confirm, true);
  assert.deepEqual(
    action.fields.map(({ key, type, required, min, max }) => ({ key, type, required, min, max })),
    [
      { key: 'bags', type: 'number', required: true, min: 1, max: 1000 },
      { key: 'price', type: 'number', required: false, min: 0, max: 20000 },
      { key: 'bag_weight', type: 'number', required: false, min: 1, max: 50 },
    ],
  );
  assert.equal(action.fields[2].default, DEFAULTS.bagWeight);
  assert.equal(action.fields[0].default, 72);
  assert.deepEqual(action.fields[0].label, {
    en: 'Bags delivered',
    fr: 'Sacs livrés',
    de: 'Gelieferte Säcke',
    es: 'Sacos entregados',
  });
  // No price anywhere: the price field starts empty.
  assert.equal('default' in action.fields[1], false);
  // The configured price, then the last one paid.
  assert.equal(delivery(SEASON, { palletPrice: 459, bagPrice: 459 / 66 }).fields[1].default, 459);
  const priced = buildLedger([
    [10, 'delivery', 66, 481.5],
    [5, 'consumption', 3],
  ]);
  assert.equal(delivery(priced, { bagPrice: 459 / 66 }).fields[1].default, 481.5);
  // A pallet at the price per bag of the last delivery, even half a pallet:
  // its total would halve the price of a bag.
  const half = buildLedger([[10, 'delivery', 33, 240]]);
  assert.equal(delivery(half, { palletSize: 66 }).fields[1].default, 480);
  assert.equal(delivery(half, { palletSize: 70 }).fields[1].default, 509.09);
  // The empty state offers the same form.
  assert.equal(delivery(createLedger(), {}).fields.length, 3);
});

test('widget: adding bags opens a form with the bags and the price per bag', () => {
  const addBag = (ledger, overrides) =>
    byType(contentOf(ledger, { overrides }), 'button').find(
      (button) => button.action.key === 'add_bag',
    ).action;
  const action = addBag(SEASON, {});
  // Kept for a Gladys without action forms: one bag, no confirmation.
  assert.deepEqual(action.params, { bags: 1 });
  assert.equal(action.confirm, undefined);
  assert.deepEqual(
    action.fields.map(({ key, required, min, max, default: value }) => ({
      key,
      required,
      min,
      max,
      value,
    })),
    [
      { key: 'bags', required: true, min: 1, max: 1000, value: 1 },
      { key: 'bag_price', required: false, min: 0, max: 100, value: undefined },
    ],
  );
  // The last price per bag, to the cent.
  const priced = buildLedger([[10, 'delivery', 66, 481.5]]);
  assert.equal(addBag(priced, {}).fields[1].default, 7.3);
  assert.equal(addBag(SEASON, { bagPrice: 7 }).fields[1].default, 7);
});

test('widget: a pre-filled value never exceeds its field', () => {
  // A single bag entered at 150 €: a typo, kept in the ledger.
  const typo = buildLedger([[10, 'delivery', 1, 150]]);
  const buttons = byType(contentOf(typo), 'button');
  const field = (key, name) =>
    buttons
      .find((button) => button.action.key === key)
      .action.fields.find((one) => one.key === name);
  assert.equal(field('add_bag', 'bag_price').default, 100);
  assert.equal(field('delivery', 'price').default, 9900, '66 bags at 150 €, within 20,000');
  const pricey = buildLedger([[10, 'delivery', 1, 600]]);
  const delivery = byType(contentOf(pricey), 'button').find(
    (button) => button.action.key === 'delivery',
  );
  assert.equal(delivery.action.fields[1].default, 20000);
});

test('widget: removing bags opens a form capped at the stock', () => {
  const consume = (ledger) =>
    byType(contentOf(ledger), 'button').find((button) => button.action.key === 'consume').action;
  const action = consume(SEASON);
  assert.deepEqual(action.params, { bags: 1 });
  assert.deepEqual(
    action.fields.map(({ key, required, min, max, default: value }) => ({
      key,
      required,
      min,
      max,
      value,
    })),
    [{ key: 'bags', required: true, min: 1, max: 94, value: 1 }],
  );
  assert.deepEqual(action.fields[0].label, {
    en: 'Bags used',
    fr: 'Sacs utilisés',
    de: 'Verbrauchte Säcke',
    es: 'Sacos usados',
  });
});

test('widget: the price of the last delivery wins over the configured one', () => {
  const rows = (ledger, overrides) =>
    Object.fromEntries(
      byType(contentOf(ledger, { overrides }), 'status')[0].items.map((item) => [
        item.label,
        item.value,
      ]),
    );
  // 72 bags at 504 € = 7 € a bag, 69 left after 3 bags in 5 days.
  const ledger = buildLedger([
    [10, 'delivery', 72, 504],
    [5, 'consumption', 3],
  ]);
  const value = '483\u00a0€ · 7,00\u00a0€/sac';
  assert.equal(rows(ledger, { bagPrice: 10 })['Valeur du stock'], value);
  assert.equal(rows(ledger, {})['Valeur du stock'], value);
  // The last price paid counts, whatever the weight of its bags.
  const light = recordMovement(
    ledger,
    { type: 'delivery', bags: 10, price: 70, bagWeight: 10 },
    daysAgo(4),
  );
  assert.equal(rows(light, {})['Valeur du stock'], '553\u00a0€ · 7,00\u00a0€/sac');
});

test('widget: the stock is worth the prices paid, lot by lot', () => {
  const rows = (ledger) =>
    Object.fromEntries(
      byType(contentOf(ledger, { overrides: {} }), 'status')[0].items.map((item) => [
        item.label,
        item.value,
      ]),
    );
  // 66 bags at 360 € (5,4545… €), 46 used, then 66 bags at 396 € (6 €):
  // 20 × 5,4545… + 66 × 6 = 505,09 €, 5,87 € a bag on average.
  const ledger = buildLedger([
    [30, 'delivery', 66, 360],
    [10, 'consumption', 46],
    [5, 'delivery', 66, 396],
  ]);
  assert.equal(rows(ledger)['Valeur du stock'], '505,09\u00a0€ · 5,87\u00a0€/sac');
});

test('widget: the chart is a step line over the period, reaching now', () => {
  const content = contentOf(SEASON, { settings: { chart_period: '30' } });
  const [chart] = byType(content, 'chart');
  assert.equal(chart.chart_type, 'stepline');
  const { points } = chart.series[0];
  assert.equal(points[0].t, daysAgo(30).toISOString());
  assert.equal(points[0].v, 66, 'the stock when the period starts');
  assert.equal(points[points.length - 1].t, NOW.toISOString());
  assert.equal(points[points.length - 1].v, 94);
  assert.deepEqual(
    chart.annotations.map((annotation) => annotation.label),
    ['+66'],
  );
});

test('widget: the status shows the last bag, the weight, the delivery and the dates', () => {
  const [status] = byType(contentOf(SEASON, { language: 'en' }), 'status');
  assert.deepEqual(
    status.items.map((item) => item.label),
    [
      'Per day',
      'Last bag used',
      'Remaining weight',
      'Last delivery',
      'Used since delivery',
      'Order before',
      'Empty around',
    ],
  );
  assert.equal(status.items[1].value, 'yesterday');
  assert.equal(status.items[2].value, '1,410 kg');
  assert.match(status.items[3].value, /\(\+66\)$/);
  // 14 + 7 + 7 bags since the pallet of 20 days ago.
  assert.equal(status.items[4].value, '28 bags · 420 kg');
});

test('widget: the use since the delivery counts recounts, in singular or plural', () => {
  const used = (steps) =>
    byType(contentOf(buildLedger(steps)), 'status')[0].items.find(
      (item) => item.label === 'Conso depuis livraison',
    );
  assert.equal(used([[5, 'delivery', 66]]).value, '0 sac · 0 kg');
  assert.equal(
    used([
      [5, 'delivery', 66],
      [3, 'consumption', 1],
    ]).value,
    '1 sac · 15 kg',
  );
  assert.equal(
    used([
      [5, 'delivery', 66],
      [3, 'consumption', 1],
      [1, 'inventory', 60],
    ]).value,
    '6 sacs · 90 kg',
  );
  assert.equal(used([[5, 'inventory', 40]]), undefined, 'no delivery yet');
});

test('widget: the last bag is told in the largest fitting unit', () => {
  const lastBag = (hoursAgo) =>
    byType(
      contentOf(
        buildLedger([
          [10, 'delivery', 66],
          [hoursAgo / 24, 'consumption', 1],
        ]),
      ),
      'status',
    )[0].items.find((item) => item.label === 'Dernier sac utilisé').value;
  assert.equal(lastBag(0), 'maintenant');
  assert.equal(lastBag(0.5), 'il y a 30 minutes');
  assert.equal(lastBag(5), 'il y a 5 heures');
  assert.equal(lastBag(72), 'il y a 3 jours');
});

test('widget: a bag price adds the stock value and the monthly cost', () => {
  const rows = (overrides) =>
    Object.fromEntries(
      byType(contentOf(SEASON, { overrides }), 'status')[0].items.map((item) => [
        item.label,
        item.value,
      ]),
    );
  // 94 bags at 7 €, 2 bags a day.
  const priced = rows({ bagPrice: 7 });
  assert.equal(priced['Valeur du stock'], '658\u00a0€ · 7,00\u00a0€/sac');
  assert.equal(priced['Coût par mois'], '420\u00a0€');
  const free = rows({});
  assert.equal(free['Valeur du stock'], undefined);
  assert.equal(free['Coût par mois'], undefined);
});

test('widget: the monthly cost burns the oldest bags first, at their price', () => {
  // 18 bags left at 5 €, then 66 at 8 €; 1 bag a day over the last 14 days.
  const ledger = buildLedger([
    [60, 'delivery', 46, 230],
    [30, 'consumption', 14],
    [20, 'delivery', 66, 528],
    ...Array.from({ length: 14 }, (_, i) => [14 - i, 'consumption', 1]),
  ]);
  const rows = Object.fromEntries(
    byType(contentOf(ledger), 'status')[0].items.map((item) => [item.label, item.value]),
  );
  assert.equal(rows['Par jour'], '1 sac/j');
  // 30 bags: the 18 at 5 €, then 12 at 8 € = 186 €, not 30 at the average price.
  assert.equal(rows['Coût par mois'], '186\u00a0€');
});

test('widget: every status row at once still fits the budget', () => {
  const content = contentOf(
    buildLedger([
      [5, 'delivery', 20],
      [1, 'consumption', 12],
    ]),
    { overrides: { bagPrice: 7, lowStockThreshold: 5 } },
  );
  assert.equal(byType(content, 'status')[0].items.length, 10);
  assert.deepEqual(validateWidgetContent(content), []);
  // Above the threshold: the order date instead of the reminder, as many rows.
  const above = contentOf(
    buildLedger([
      [5, 'delivery', 40],
      [1, 'consumption', 12],
    ]),
    { overrides: { bagPrice: 7, lowStockThreshold: 5 } },
  );
  assert.equal(byType(above, 'status')[0].items.length, 10);
  assert.deepEqual(validateWidgetContent(above), []);
});

test('widget: the season cost, first in first out, from the month the season starts', () => {
  const rows = (ledger, settings, overrides = {}) =>
    Object.fromEntries(
      byType(contentOf(ledger, { settings, overrides }), 'status')[0].items.map((item) => [
        item.label,
        item.value,
      ]),
    );
  // NOW is 23 Sept 2026: an October season started on 1 Oct 2025.
  const ledger = buildLedger([
    [400, 'delivery', 10, 60],
    [100, 'delivery', 66, 528],
    [50, 'consumption', 12],
    [10, 'consumption', 4],
  ]);
  // 10 bags at 6 €, then 6 at 8 €.
  assert.equal(rows(ledger, {})['Coût de la saison'], '108\u00a0€ · 16 sacs');
  // A September season started on 1 Sept 2026: the last 4 bags, at 8 €.
  assert.equal(rows(ledger, { season_start: '9' })['Coût de la saison'], '32\u00a0€ · 4 sacs');
  // To the cent: 2 bags at 5.45 € are 10.90 €, not 11 €.
  const cheap = buildLedger([
    [100, 'delivery', 10, 54.5],
    [10, 'consumption', 2],
  ]);
  assert.equal(rows(cheap, {})['Coût de la saison'], '10,90\u00a0€ · 2 sacs');
  // A first stock counted without a price: told apart, valued at the
  // configured price when there is one.
  const counted = buildLedger([
    [100, 'inventory', 12],
    [50, 'delivery', 66, 528],
    [10, 'consumption', 20],
  ]);
  assert.equal(rows(counted, {})['Coût de la saison'], '64\u00a0€ · 20 sacs (12 sans prix)');
  assert.equal(rows(counted, {}, { bagPrice: 7 })['Coût de la saison'], '148\u00a0€ · 20 sacs');
  // No bag used this season: no row.
  const idle = buildLedger([[400, 'delivery', 10, 60]]);
  assert.equal(rows(idle, {})['Coût de la saison'], undefined);
});

test('widget: single bags are not marked on the chart, pallets are', () => {
  const content = contentOf(
    buildLedger([
      [10, 'delivery', 66],
      [5, 'delivery', 1],
      [4, 'delivery', 1],
      [3, 'delivery', 5],
    ]),
  );
  assert.deepEqual(
    byType(content, 'chart')[0].annotations.map((annotation) => annotation.label),
    ['+66', '+5'],
  );
});

test('buildStockPoints: a history starting inside the period starts from zero', () => {
  const points = buildStockPoints(
    buildLedger([
      [5, 'delivery', 66],
      [1, 'consumption', 1],
    ]).movements,
    NOW,
    90,
  );
  assert.deepEqual(
    points.map((point) => point.v),
    [0, 66, 65, 65],
  );
});

test('buildStockPoints: a history opened by an inventory starts at the counted stock', () => {
  const points = buildStockPoints(
    buildLedger([
      [5, 'inventory', 12],
      [1, 'consumption', 1],
    ]).movements,
    NOW,
    90,
  );
  assert.deepEqual(
    points.map((point) => point.v),
    [12, 11, 11],
  );
});

test('buildStockPoints: a quiet period is a flat line at the last stock', () => {
  const points = buildStockPoints(buildLedger([[100, 'delivery', 66]]).movements, NOW, 30);
  assert.deepEqual(
    points.map((point) => point.v),
    [66, 66],
  );
});

test('buildStockPoints: never exceeds the 300 points of the contract', () => {
  const steps = [[80, 'delivery', 1000]];
  for (let i = 0; i < 400; i += 1) {
    steps.push([79 - i * 0.1, 'consumption', 1]);
  }
  const content = contentOf(buildLedger(steps));
  assert.equal(byType(content, 'chart')[0].series[0].points.length, 300);
  assert.deepEqual(validateWidgetContent(content), []);
});

test('readChartDays / stockColor', () => {
  assert.equal(readChartDays({}), 90);
  assert.equal(readChartDays({ chart_period: '365' }), 365);
  assert.equal(readChartDays({ chart_period: 'x' }), 90);
  assert.equal(stockColor(0, 10), 'danger');
  assert.equal(stockColor(10, 10), 'warning');
  assert.equal(stockColor(11, 10), 'success');
});

test('widget: an added stock is named in the chart title', () => {
  assert.equal(byType(contentOf(SEASON), 'chart')[0].title, 'Stock (sacs)');
  const content = contentOf(SEASON, { stockName: 'x'.repeat(24) });
  assert.equal(byType(content, 'chart')[0].title, `${'x'.repeat(24)} · Stock (sacs)`);
  assert.deepEqual(validateWidgetContent(content), [], 'the longest name fits');
});

test('widget: a removed stock says so', () => {
  const content = buildUnknownStockContent('fr');
  assert.match(content.components[0].text, /supprimé/);
  assert.deepEqual(validateWidgetContent(content), []);
});

test('widget: the consumption view is a bar chart of the bags used', () => {
  const content = contentOf(SEASON, {
    settings: { chart_view: 'consumption', chart_period: '30' },
  });
  const [chart] = byType(content, 'chart');
  assert.equal(chart.chart_type, 'bar');
  assert.equal(chart.title, 'Sacs utilisés par jour');
  assert.equal(chart.annotations, undefined);
  // 14 + 7 + 7 bags used over the last 30 days (the 10 of 30 days ago may
  // fall just before the first bar, depending on the time zone).
  const total = chart.series[0].points.reduce((sum, point) => sum + point.v, 0);
  assert.ok(total === 28 || total === 38, `total ${total}`);
  assert.deepEqual(validateWidgetContent(content), []);
});

test('widget: over a year the bars are weekly, and fit the title with a stock name', () => {
  const content = contentOf(SEASON, {
    settings: { chart_view: 'consumption', chart_period: '365' },
    stockName: 'x'.repeat(24),
  });
  const [chart] = byType(content, 'chart');
  assert.equal(chart.title, `${'x'.repeat(24)} · sacs/semaine`);
  assert.deepEqual(validateWidgetContent(content), []);
  assert.equal(
    byType(
      contentOf(SEASON, { settings: { chart_view: 'consumption', chart_period: '365' } }),
      'chart',
    )[0].title,
    'Sacs utilisés par semaine',
  );
});

test('buildConsumptionPoints: one bar per day, 0 on the days without a fill', () => {
  const ledger = buildLedger([
    [10, 'delivery', 66],
    [3, 'consumption', 2],
    [3 - 1 / 1440, 'consumption', 1],
    [1, 'consumption', 1],
  ]);
  const points = buildConsumptionPoints(ledger.movements, NOW, 30);
  assert.equal(points.length, 31);
  assert.equal(points.filter((point) => point.v > 0).length, 2);
  assert.deepEqual(
    points.filter((point) => point.v > 0).map((point) => point.v),
    [3, 1],
  );
  points.forEach((point) => {
    const date = new Date(point.t);
    assert.equal(date.getHours() + date.getMinutes(), 0, 'each bar starts at local midnight');
  });
});

test('buildConsumptionPoints: a recount puts its missing bags on its day', () => {
  const ledger = buildLedger([
    [10, 'delivery', 66],
    [2, 'inventory', 60],
  ]);
  const bars = buildConsumptionPoints(ledger.movements, NOW, 30).filter((point) => point.v > 0);
  assert.deepEqual(
    bars.map((point) => point.v),
    [6],
  );
});

test('buildConsumptionPoints: weekly bars start on Monday and stay under the point limit', () => {
  const points = buildConsumptionPoints(SEASON.movements, NOW, 365);
  assert.ok(points.length >= 53 && points.length <= 54, `${points.length} bars`);
  points.forEach((point) => assert.equal(new Date(point.t).getDay(), 1));
  const total = points.reduce((sum, point) => sum + point.v, 0);
  assert.equal(total, 10 + 14 + 7 + 7);
});

test('readChartView', () => {
  assert.equal(readChartView({}), 'stock');
  assert.equal(readChartView({ chart_view: 'consumption' }), 'consumption');
  assert.equal(readChartView({ chart_view: 'x' }), 'stock');
});
