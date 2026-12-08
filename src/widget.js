// -----------------------------------------------------------------------------
// Content of the "Pellet stock" dashboard widget.
//
// The core renders a declarative vocabulary (SDK 0.14, contract "dashboard
// widgets"): we only describe WHAT to show. Everything is computed inline from
// the ledger — never bound to the device features — so the widget works even
// when the user never added the device from the Discovery screen.
//
// Budget reminders (the core drops components beyond them, in content order):
// 8 components, 1 focal (the chart), 6 tiles, 2 texts, 1 status, 4 buttons.
// The four buttons take half of it, so the content is always exactly 2
// tiles + chart + status + 4 buttons: the secondary figures (daily rate,
// low-stock reminder, cost…) go into the status rows, which hold up to 10 —
// all 10 at most here (the low-stock reminder replaces the order date): a
// new row must take the place of another, or share one.
// -----------------------------------------------------------------------------

import { DAY_MS, LIMITS, MOVEMENT_TYPES, WIDGET_ACTIONS } from './constants.js';
import { message, resolveLanguage, translate } from './i18n.js';
import { costOver, nextBagsCost, seasonStart, stockValue } from './cost.js';
import { consumedBags, isPalletDelivery } from './ledger.js';

// The two views of the chart, picked per widget instance.
const CHART_VIEWS = {
  // A step function: each movement jumps, nothing in between.
  STOCK: 'stock',
  // Bars of the bags used per day (per week over a year).
  CONSUMPTION: 'consumption',
};
// Beyond this period the consumption bars are weekly: 365 daily bars would
// exceed the 300 points of an inline series, and would be unreadable anyway.
const MAX_DAILY_BARS_DAYS = 90;
// Contract bound of an inline series.
const MAX_CHART_POINTS = 300;
// Contract bound of the chart annotations.
const MAX_ANNOTATIONS = 8;

// The stock moves a few times a day at most, and every change we make nudges
// the core (requestWidgetRefresh): the TTL only has to cover the slow drift
// of the autonomy, recomputed hourly.
const TTL_SECONDS = 3600;

const DEFAULT_CHART_DAYS = 90;

// The heating season starts in October, unless the widget says otherwise.
const DEFAULT_SEASON_MONTH = 10;

// The monthly cost is the daily rate over an average month.
const DAYS_PER_MONTH = 30;

/**
 * @description Read the chart period of a widget instance.
 * @param {object} settings - The widget instance settings.
 * @returns {number} The period, in days.
 * @example
 * readChartDays({ chart_period: '30' }); // -> 30
 */
function readChartDays(settings) {
  const days = Number(settings.chart_period);
  return Number.isInteger(days) && days > 0 ? days : DEFAULT_CHART_DAYS;
}

/**
 * @description Read the month the heating season starts, for a widget instance.
 * @param {object} settings - The widget instance settings.
 * @returns {number} The month, 1-12.
 * @example
 * readSeasonMonth({ season_start: '9' }); // -> 9
 */
function readSeasonMonth(settings) {
  const month = Number(settings.season_start);
  return Number.isInteger(month) && month >= 1 && month <= 12 ? month : DEFAULT_SEASON_MONTH;
}

/**
 * @description Read the chart view of a widget instance.
 * @param {object} settings - The widget instance settings.
 * @returns {string} One of CHART_VIEWS, the stock by default.
 * @example
 * readChartView({ chart_view: 'consumption' }); // -> 'consumption'
 */
function readChartView(settings) {
  return settings.chart_view === CHART_VIEWS.CONSUMPTION
    ? CHART_VIEWS.CONSUMPTION
    : CHART_VIEWS.STOCK;
}

/**
 * @description Format a date as "23 Sept" in the requested language.
 * @param {Date} date - The date.
 * @param {string} language - `fr` or `en`.
 * @returns {string} The short date.
 * @example
 * formatShortDate(new Date('2026-09-23'), 'fr'); // -> '23 sept.'
 */
function formatShortDate(date, language) {
  return new Intl.DateTimeFormat(language, { day: 'numeric', month: 'short' }).format(date);
}

/**
 * @description Format a number with the separators of the language.
 * @param {number} value - The number.
 * @param {string} language - `fr` or `en`.
 * @returns {string} The formatted number.
 * @example
 * formatNumber(1080, 'fr'); // -> '1 080'
 */
function formatNumber(value, language) {
  return new Intl.NumberFormat(language, { maximumFractionDigits: 1 }).format(value);
}

/**
 * @description Format an amount in euros, to the cent (2 bags at 5.45 € must
 * read 10.90 €, not 11 €), without decimals when it is a whole amount.
 * @param {number} value - The amount.
 * @param {string} language - `fr` or `en`.
 * @returns {string} The formatted amount.
 * @example
 * formatEuros(1234.4, 'fr'); // -> '1 234,40 €'
 * formatEuros(32, 'fr'); // -> '32 €'
 */
function formatEuros(value, language) {
  return new Intl.NumberFormat(language, {
    style: 'currency',
    currency: 'EUR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
    trailingZeroDisplay: 'stripIfInteger',
  }).format(value);
}

/**
 * @description Format a unit price in euros, to the cent.
 * @param {number} value - The price.
 * @param {string} language - `fr` or `en`.
 * @returns {string} The formatted price.
 * @example
 * formatUnitPrice(7.2954, 'fr'); // -> '7,30 €'
 */
function formatUnitPrice(value, language) {
  return new Intl.NumberFormat(language, {
    style: 'currency',
    currency: 'EUR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

/**
 * @description Round an amount to the cent.
 * @param {number} value - The amount, in euros.
 * @returns {number} The rounded amount.
 * @example
 * roundCents(7.2954); // -> 7.3
 */
function roundCents(value) {
  return Math.round(value * 100) / 100;
}

/**
 * @description Keep a pre-filled value within the bounds of its field: the
 * core would refuse the form sent as pre-filled (a price per bag above 100 €
 * after a typo in an old delivery, say).
 * @param {number} value - The value.
 * @param {{min: number, max: number}} limits - The bounds of the field.
 * @returns {number} The value, clamped.
 * @example
 * withinField(25000, LIMITS.deliveryPrice); // -> 20000
 */
function withinField(value, { min, max }) {
  return Math.min(max, Math.max(min, value));
}

/**
 * @description Format how long ago a date was, in the largest fitting unit.
 * @param {Date} date - The past date.
 * @param {Date} now - The current time.
 * @param {string} language - `fr` or `en`.
 * @returns {string} The relative time.
 * @example
 * formatAgo(new Date(Date.now() - 3 * 86400000), new Date(), 'fr'); // -> 'il y a 3 jours'
 */
function formatAgo(date, now, language) {
  const format = new Intl.RelativeTimeFormat(language, { numeric: 'auto' });
  const minutes = Math.max(0, Math.floor((now.getTime() - date.getTime()) / 60000));
  if (minutes < 1) {
    return format.format(0, 'second');
  }
  if (minutes < 60) {
    return format.format(-minutes, 'minute');
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return format.format(-hours, 'hour');
  }
  return format.format(-Math.floor(hours / 24), 'day');
}

/**
 * @description Semantic color of the stock level.
 * @param {number} stock - The stock, in bags.
 * @param {number} threshold - The low-stock threshold.
 * @returns {string} A widget color.
 * @example
 * stockColor(3, 10); // -> 'warning'
 */
function stockColor(stock, threshold) {
  if (stock === 0) {
    return 'danger';
  }
  return stock <= threshold ? 'warning' : 'success';
}

/**
 * @description Build the inline stock series over the chosen period: one
 * point where the period starts, one per movement, one at `now` — so the
 * step line always reaches the present. A history opened by an inventory
 * starts at the counted stock: the zero before it was never a real stock.
 * @param {Array<object>} movements - The ledger movements, oldest first.
 * @param {Date} now - The current time.
 * @param {number} days - The period, in days.
 * @returns {Array<{t: string, v: number}>} The chart points.
 * @example
 * const points = buildStockPoints(ledger.movements, new Date(), 90);
 */
function buildStockPoints(movements, now, days) {
  const start = now.getTime() - days * DAY_MS;
  const inPeriod = movements.filter((movement) => Date.parse(movement.t) >= start);
  const points = [];
  const before = movements[movements.length - inPeriod.length - 1];
  if (before) {
    points.push({ t: new Date(start).toISOString(), v: before.after });
  } else if (inPeriod.length > 0 && inPeriod[0].type !== MOVEMENT_TYPES.INVENTORY) {
    // The history starts inside the period: start from the stock before it.
    points.push({ t: inPeriod[0].t, v: inPeriod[0].before });
  }
  inPeriod.forEach((movement) => points.push({ t: movement.t, v: movement.after }));
  const last = points[points.length - 1];
  if (last) {
    points.push({ t: now.toISOString(), v: last.v });
  }
  // Keep the most recent points: the first one carries the period start.
  return points.length > MAX_CHART_POINTS
    ? [points[0], ...points.slice(-(MAX_CHART_POINTS - 1))]
    : points;
}

/**
 * @description The start of the day of a date, in the local time zone.
 * @param {number} ms - A timestamp.
 * @returns {Date} Midnight of that day.
 * @example
 * startOfDay(Date.now());
 */
function startOfDay(ms) {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date;
}

/**
 * @description The start of the week (Monday) of a date, in the local time zone.
 * @param {number} ms - A timestamp.
 * @returns {Date} Midnight of that Monday.
 * @example
 * startOfWeek(Date.now());
 */
function startOfWeek(ms) {
  const date = startOfDay(ms);
  date.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  return date;
}

/**
 * @description Build the consumption bars over the chosen period: the bags
 * used per day, or per week beyond 3 months. Every day (week) of the period
 * has its bar, 0 included, so the gaps read as days without a fill. A
 * downward recount has no date for its missing bags: they land on the day of
 * the recount.
 * @param {Array<object>} movements - The ledger movements, oldest first.
 * @param {Date} now - The current time.
 * @param {number} days - The period, in days.
 * @returns {Array<{t: string, v: number}>} The chart points, one per bar.
 * @example
 * const points = buildConsumptionPoints(ledger.movements, new Date(), 30);
 */
function buildConsumptionPoints(movements, now, days) {
  const weekly = days > MAX_DAILY_BARS_DAYS;
  const bucketOf = weekly ? startOfWeek : startOfDay;
  const bars = new Map();
  const cursor = bucketOf(now.getTime() - days * DAY_MS);
  while (cursor.getTime() <= now.getTime()) {
    bars.set(cursor.getTime(), 0);
    cursor.setDate(cursor.getDate() + (weekly ? 7 : 1));
  }
  movements.forEach((movement) => {
    const bucket = bucketOf(Date.parse(movement.t)).getTime();
    if (bars.has(bucket)) {
      bars.set(bucket, bars.get(bucket) + consumedBags(movement));
    }
  });
  return [...bars].map(([t, v]) => ({ t: new Date(t).toISOString(), v }));
}

/**
 * @description Mark the deliveries of the period on the chart. Bags bought
 * on their own (the "Add bag(s)" button) are left out: a few of them would
 * push the deliveries out of the 8 annotations the chart allows.
 * @param {Array<object>} movements - The ledger movements, oldest first.
 * @param {Date} now - The current time.
 * @param {number} days - The period, in days.
 * @param {Function} [label] - `(movement) => string`, the label of a delivery.
 * @returns {Array<object>} The chart annotations (the most recent ones).
 * @example
 * const annotations = buildDeliveryAnnotations(ledger.movements, new Date(), 90);
 */
function buildDeliveryAnnotations(movements, now, days, label = (movement) => `+${movement.bags}`) {
  const start = now.getTime() - days * DAY_MS;
  return movements
    .filter((movement) => isPalletDelivery(movement) && Date.parse(movement.t) >= start)
    .slice(-MAX_ANNOTATIONS)
    .map((movement) => ({
      t: movement.t,
      value: movement.after,
      label: label(movement),
      color: 'info',
    }));
}

/**
 * @description Build the widget content.
 * @param {object} params - The inputs.
 * @param {{movements: Array<object>}} params.ledger - The ledger.
 * @param {object} params.stats - The figures computed by computeStats().
 * @param {object} params.config - The normalized config.
 * @param {object} [params.settings] - The widget instance settings.
 * @param {string} [params.language] - The language of the requesting user.
 * @param {string|null} [params.stockName] - The name of an added stock, shown in the chart title.
 * @param {Date} params.now - The current time.
 * @returns {{ttl_seconds: number, components: Array<object>}} The widget content.
 * @example
 * const content = buildWidgetContent({ ledger, stats, config, settings, language: 'fr', now: new Date() });
 */
function buildWidgetContent({ ledger, stats, config, settings = {}, language, stockName, now }) {
  const lang = resolveLanguage(language);
  const t = (key, params) => translate(lang, key, params);
  const showButtons = settings.show_buttons !== false;
  // The price paid for the last delivery wins over the configured one: it
  // follows the market without a trip to the Configuration screen.
  const bagPrice = stats.bagPrice ?? config.bagPrice;
  // Pre-filled for the bags pre-filled next to it: the last delivery may have
  // been half a pallet, whose total would halve the price of a bag.
  const palletPrice = bagPrice === null ? null : roundCents(bagPrice * config.palletSize);

  // Every button opens a form on a Gladys with widget action forms. Without
  // them, the core drops `fields` and sends `params`: one bag, or the
  // configured pallet size after a confirmation.
  const bagsField = (label, { max = LIMITS.movementBags.max, value = 1 } = {}) => ({
    key: 'bags',
    type: 'number',
    label: message(label),
    required: true,
    min: LIMITS.movementBags.min,
    max,
    default: value,
  });

  const deliveryButton = {
    type: 'button',
    label: t('button_delivery'),
    icon: 'truck',
    style: 'secondary',
    action: {
      key: WIDGET_ACTIONS.DELIVERY,
      // With a form, the form is the confirmation and the bags come from `values`.
      params: { bags: config.palletSize },
      confirm: true,
      fields: [
        bagsField('field_bags', { value: config.palletSize }),
        {
          key: 'price',
          type: 'number',
          label: message('field_price'),
          description: message('field_price_description'),
          required: false,
          min: LIMITS.deliveryPrice.min,
          max: LIMITS.deliveryPrice.max,
          ...(palletPrice !== null && {
            default: withinField(palletPrice, LIMITS.deliveryPrice),
          }),
        },
        {
          key: 'bag_weight',
          type: 'number',
          label: message('field_bag_weight'),
          required: false,
          min: LIMITS.bagWeight.min,
          max: LIMITS.bagWeight.max,
          default: withinField(config.bagWeight, LIMITS.bagWeight),
        },
      ],
    },
  };

  // Bags bought on their own are priced per bag: the price on the shelf.
  const addBagButton = {
    type: 'button',
    label: t('button_add_bag'),
    icon: 'arrow-up-circle',
    style: 'secondary',
    action: {
      key: WIDGET_ACTIONS.ADD_BAG,
      params: { bags: 1 },
      fields: [
        bagsField('field_bags_added'),
        {
          key: 'bag_price',
          type: 'number',
          label: message('field_bag_price'),
          description: message('field_bag_price_description'),
          required: false,
          min: LIMITS.bagPrice.min,
          max: LIMITS.bagPrice.max,
          ...(bagPrice !== null && {
            default: withinField(roundCents(bagPrice), LIMITS.bagPrice),
          }),
        },
      ],
    },
  };

  if (!stats.hasHistory) {
    return {
      ttl_seconds: TTL_SECONDS,
      components: [
        { type: 'text', variant: 'body', text: t('empty_state') },
        ...(showButtons ? [addBagButton, deliveryButton] : []),
      ],
    };
  }

  const components = [];
  const color = stockColor(stats.stock, config.lowStockThreshold);

  components.push({
    type: 'value',
    label: t('stock'),
    value: stats.stock,
    unit: t('unit_bags'),
    icon: 'package',
    color,
  });

  if (stats.autonomyDays !== null) {
    components.push({
      type: 'value',
      label: t('autonomy'),
      value: stats.autonomyDays,
      unit: t('unit_days'),
      icon: 'clock',
      color: stats.stock === 0 ? 'danger' : 'neutral',
    });
  } else {
    components.push({ type: 'value', label: t('autonomy'), value: '—', icon: 'clock' });
  }

  const days = readChartDays(settings);
  // The core owns the widget header: the chart title is where an added
  // stock says which house it is — with a short title, to fit 40 characters.
  const chartTitle = (long, short) => (stockName ? `${stockName} · ${t(short)}` : t(long));
  if (readChartView(settings) === CHART_VIEWS.CONSUMPTION) {
    const weekly = days > MAX_DAILY_BARS_DAYS;
    components.push({
      type: 'chart',
      chart_type: 'bar',
      title: weekly
        ? chartTitle('chart_used_week', 'chart_used_week_short')
        : chartTitle('chart_used_day', 'chart_used_day_short'),
      series: [
        { name: t('bags_used'), points: buildConsumptionPoints(ledger.movements, now, days) },
      ],
    });
  } else {
    const points = buildStockPoints(ledger.movements, now, days);
    if (points.length >= 2) {
      components.push({
        type: 'chart',
        chart_type: 'stepline',
        title: chartTitle('chart_title', 'chart_title'),
        series: [{ name: t('stock'), points }],
        annotations: buildDeliveryAnnotations(ledger.movements, now, days),
      });
    }
  }

  const statusItems = [];
  if (stats.stock <= config.lowStockThreshold) {
    statusItems.push({
      label: t('low_stock'),
      value: t('order_now'),
      icon: 'alert-triangle',
      color,
    });
  }
  let rateValue = t('rate_pending');
  if (stats.dailyRate === 0) {
    rateValue = t('no_consumption');
  } else if (stats.dailyRate !== null) {
    rateValue = `${formatNumber(stats.dailyRate, lang)} ${t('unit_per_day')}`;
  }
  statusItems.push({ label: t('per_day'), value: rateValue, icon: 'trending-down' });
  if (stats.lastConsumption) {
    statusItems.push({
      label: t('last_bag'),
      value: formatAgo(new Date(stats.lastConsumption.t), now, lang),
      icon: 'arrow-down-circle',
    });
  }
  statusItems.push({
    label: t('remaining_weight'),
    value: `${formatNumber(stats.remainingKg, lang)} kg`,
    icon: 'box',
    color,
  });
  if (bagPrice !== null) {
    // The stock is worth what was paid for it, lot by lot (bags of an older,
    // cheaper delivery still count at their price); the bag price shown is its
    // average. A lot of unknown price counts at the last price known.
    const held = stockValue(ledger.movements, { bagPrice, bagWeight: config.bagWeight });
    const averagePrice = held.bags > 0 ? held.cost / held.bags : bagPrice;
    // One row for the value and the bag price: the status is nearly full, and
    // with the price per kg too the row was cut on a phone.
    statusItems.push({
      label: t('stock_value'),
      value: t('stock_value_detail', {
        value: formatEuros(held.cost, lang),
        bag: formatUnitPrice(averagePrice, lang),
      }),
      icon: 'tag',
    });
    if (stats.dailyRate > 0) {
      // The next bags burnt are the oldest in stock, each lot at its price
      // (first in, first out), then the next delivery at the last price.
      const month = nextBagsCost(ledger.movements, stats.dailyRate * DAYS_PER_MONTH, {
        bagPrice,
        bagWeight: config.bagWeight,
      });
      statusItems.push({
        label: t('monthly_cost'),
        value: formatEuros(month.cost, lang),
        icon: 'credit-card',
      });
    }
    // What the bags used since the season started cost, first in first out.
    const season = costOver(
      ledger.movements,
      seasonStart(now, readSeasonMonth(settings)),
      null,
      config,
    );
    if (season.bags > 0) {
      statusItems.push({
        label: t('season_cost'),
        value: t(season.unpricedBags > 0 ? 'season_cost_value_unpriced' : 'season_cost_value', {
          cost: formatEuros(season.cost, lang),
          bags: formatNumber(season.bags, lang),
          unpriced: formatNumber(season.unpricedBags, lang),
        }),
        icon: 'thermometer',
      });
    }
  }
  if (stats.lastDelivery) {
    statusItems.push({
      label: t('last_delivery'),
      value: t('last_delivery_value', {
        date: formatShortDate(new Date(stats.lastDelivery.t), lang),
        bags: stats.lastDelivery.bags,
      }),
      icon: 'truck',
      color: 'info',
    });
    const used = stats.consumedSinceDelivery;
    const usedUnit = new Intl.PluralRules(lang).select(used) === 'one' ? 'unit_bag' : 'unit_bags';
    statusItems.push({
      label: t('used_since_delivery'),
      value: `${formatNumber(used, lang)} ${t(usedUnit)} · ${formatNumber(stats.usedKgSinceDelivery, lang)} kg`,
      icon: 'bar-chart-2',
    });
  }
  if (stats.orderDate) {
    statusItems.push({
      label: t('order_before'),
      value: formatShortDate(stats.orderDate, lang),
      icon: 'shopping-cart',
      color: 'info',
    });
  }
  if (stats.emptyDate && stats.stock > 0) {
    statusItems.push({
      label: t('empty_around'),
      value: formatShortDate(stats.emptyDate, lang),
      icon: 'calendar',
      color,
    });
  }
  components.push({ type: 'status', items: statusItems });

  if (showButtons) {
    if (stats.stock > 0) {
      components.push({
        type: 'button',
        label: t('button_consume'),
        icon: 'arrow-down-circle',
        // Not `primary`: the core draws its icon too dark to be seen.
        style: 'secondary',
        action: {
          key: WIDGET_ACTIONS.CONSUME,
          params: { bags: 1 },
          // Never more than the stock: the core refuses it before sending.
          fields: [
            bagsField('field_bags_used', {
              max: Math.min(stats.stock, LIMITS.movementBags.max),
            }),
          ],
        },
      });
    }
    components.push(addBagButton);
    components.push(deliveryButton);
    components.push({
      type: 'button',
      label: t('button_undo'),
      icon: 'rotate-ccw',
      style: 'secondary',
      action: { key: WIDGET_ACTIONS.UNDO, confirm: true },
    });
  }

  return { ttl_seconds: TTL_SECONDS, components };
}

/**
 * @description The content of a widget that only has something to say: its
 * stock was removed, is of the other type, or is still to be picked.
 * @param {string} [language] - The language of the requesting user.
 * @param {string} [key] - The message key.
 * @returns {{ttl_seconds: number, components: Array<object>}} The widget content.
 * @example
 * const content = buildUnknownStockContent('fr');
 */
function buildUnknownStockContent(language, key = 'widget_unknown_stock') {
  return {
    ttl_seconds: TTL_SECONDS,
    components: [
      { type: 'text', variant: 'body', text: translate(resolveLanguage(language), key) },
    ],
  };
}

export {
  CHART_VIEWS,
  DAYS_PER_MONTH,
  MAX_DAILY_BARS_DAYS,
  formatAgo,
  formatEuros,
  formatNumber,
  formatShortDate,
  formatUnitPrice,
  roundCents,
  withinField,
  buildWidgetContent,
  buildUnknownStockContent,
  buildStockPoints,
  buildConsumptionPoints,
  readChartView,
  readSeasonMonth,
  buildDeliveryAnnotations,
  readChartDays,
  stockColor,
  TTL_SECONDS,
};
