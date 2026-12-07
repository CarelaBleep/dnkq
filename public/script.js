'use strict';
const COURT_OPEN = 6;
const COURT_CLOSE = 22;
const OPENPLAY_DURATION = 240;
const OPENPLAY_DURATION_HOURS = OPENPLAY_DURATION / 60;
const OPENPLAY_START_HOURS = [6, 13, 18];
const OPENPLAY_CAPACITY = 8;
const OPENPLAY_MATCH_MINUTES = 15;
const OPENPLAY_MATCH_COUNT = OPENPLAY_DURATION / OPENPLAY_MATCH_MINUTES;
const OPENPLAY_MIN_PLAYERS = 4;
const OPENPLAY_JOIN_WINDOW_MINUTES = 120;
const OPENPLAY_SCHEDULE_VERSION = 1;
const OPENPLAY_TIME_VERSION = 2;
const DEMO_BOOKING_TIME_VERSION = 4;
const DEMO_DATA_STOP_DATE = '2026-12-03';
const PLAYER_SEED_VERSION = 2;
const BOOKING_REMINDER_LEAD_MS = 30 * 60 * 1000;
const BOOKING_REMINDER_CHECK_MS = 15 * 1000;
const DB_KEY = 'dnkq_db';
const SESSION_KEY = 'dnkq_session';
let mysqlAvailable = true;
let stateSaveQueue = Promise.resolve();
const bookingReminderCache = new Map();

const $ = (sel, root = document) => root.querySelector(sel);
const peso = n => '₱' + Number(n).toLocaleString('en-PH');
const uid = p => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const pad = n => String(n).padStart(2, '0');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function philippineTimeNow() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date());
  const value = type => parts.find(part => part.type === type)?.value;
  return {
    date: `${value('year')}-${value('month')}-${value('day')}`,
    hour: Number(value('hour')),
    minute: Number(value('minute'))
  };
}

function todayStr() {
  return philippineTimeNow().date;
}
function isDemoDataGenerationStopped() {
  return todayStr() >= DEMO_DATA_STOP_DATE;
}
function fmtDate(str) {
  const [y, m, d] = str.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-PH', { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' });
}
function fmtStamp(iso) {
  return new Date(iso).toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short' });
}
function hourLabel(h) {
  return (h % 12 || 12) + ':00 ' + (h >= 12 ? 'PM' : 'AM');
}
function openPlayTimeConflict(date, startHour, sessions, bookings) {
  const endHour = startHour + OPENPLAY_DURATION_HOURS;
  return bookings.some(booking => booking.date === date && booking.status !== 'Cancelled'
    && Array.isArray(booking.hours)
    && booking.hours.some(bookedHour => bookedHour >= startHour && bookedHour < endHour))
    || sessions.some(session => session.date === date && session.status !== 'Completed'
      && Number(session.startHour) < endHour
      && Number(session.startHour) + OPENPLAY_DURATION_HOURS > startHour);
}
function migrateLegacyOpenPlayTimes(sessions) {
  sessions.forEach(session => {
    if (Number(session.startHour) === 10) session.startHour = 13;
    else if (Number(session.startHour) === 14) session.startHour = 18;
  });
}
function nextDemoReservationWindow(startDate, duration, bookings, sessions, excludedBooking, preferredStartHour) {
  const date = new Date(`${startDate}T00:00:00Z`);
  const startHours = preferredStartHour === undefined
    ? OPENPLAY_START_HOURS
    : [preferredStartHour, ...OPENPLAY_START_HOURS.filter(hour => hour !== preferredStartHour)];
  for (let day = 0; day < 365; day += 1) {
    date.setUTCDate(date.getUTCDate() + (day ? 1 : 0));
    const dateString = date.toISOString().slice(0, 10);
    for (const startHour of startHours) {
      const endHour = startHour + duration;
      if (endHour > startHour + OPENPLAY_DURATION_HOURS) continue;
      const bookingConflict = bookings.some(booking => booking !== excludedBooking
        && booking.date === dateString
        && booking.status !== 'Cancelled'
        && Array.isArray(booking.hours)
        && booking.hours.some(hour => hour >= startHour && hour < endHour));
      const sessionConflict = sessions.some(session => session.date === dateString
        && session.status !== 'Completed'
        && Number(session.startHour) < endHour
        && Number(session.startHour) + OPENPLAY_DURATION_HOURS > startHour);
      if (!bookingConflict && !sessionConflict) {
        return {
          date: dateString,
          hours: Array.from({ length: duration }, (_, index) => startHour + index)
        };
      }
    }
  }
  return null;
}
function nextDemoWholeDayDate(startDate, bookings, sessions, excludedBooking) {
  const date = new Date(`${startDate}T00:00:00Z`);
  for (let day = 0; day < 365; day += 1) {
    date.setUTCDate(date.getUTCDate() + (day ? 1 : 0));
    const dateString = date.toISOString().slice(0, 10);
    const bookingConflict = bookings.some(booking => booking !== excludedBooking
      && booking.date === dateString
      && booking.status !== 'Cancelled');
    const sessionConflict = sessions.some(session =>
      session.date === dateString && session.status !== 'Completed');
    if (!bookingConflict && !sessionConflict) return dateString;
  }
  return null;
}
function bookingOverlapsOpenPlayWindow(booking) {
  return Array.isArray(booking.hours) && booking.hours.some(hour =>
    OPENPLAY_START_HOURS.some(startHour =>
      hour >= startHour && hour < startHour + OPENPLAY_DURATION_HOURS));
}
function openPlayTimeSlots(date) {
  return OPENPLAY_START_HOURS.map(h => {
    const session = db.openplays.find(s => s.date === date && s.status !== 'Completed'
      && Number(s.startHour) < h + OPENPLAY_DURATION_HOURS
      && Number(s.startHour) + OPENPLAY_DURATION_HOURS > h);
    const past = hasOpenPlayStarted(date, h);
    return {
      hour: h,
      joinedCount: session ? session.players.length : 0,
      disabled: openPlayTimeConflict(date, h, db.openplays, db.bookings) || past
    };
  });
}
function hoursText(b) {
  if (b.type === 'whole') return 'Whole day (' + hourLabel(COURT_OPEN) + ' – ' + hourLabel(COURT_CLOSE) + ')';
  const hs = [...b.hours].sort((a, c) => a - c);
  const groups = [];
  hs.forEach(h => {
    const last = groups[groups.length - 1];
    if (last && last[1] === h - 1) last[1] = h; else groups.push([h, h]);
  });
  return groups.map(g => hourLabel(g[0]) + ' – ' + hourLabel(g[1] + 1)).join(', ');
}

function initialPlayers() {
  const names = ['Mika Santos', 'Rafael Cruz', 'Andrea Reyes', 'Luis Mendoza', 'Bea Navarro', 'Carlo Dela Cruz', 'Trisha Villanueva', 'Marco Bautista'];
  return Array.from({ length: OPENPLAY_CAPACITY }, (_, index) => {
    const number = String(index + 1).padStart(2, '0');
    return {
      id: 'demo-player-' + number,
      role: 'user',
      name: names[index],
      caption: '',
      contact: '091000000' + number,
      username: 'player' + number,
      password: 'Player' + number + '!',
      joined: new Date(Date.now() - (30 - index * 3) * 24 * 60 * 60 * 1000).toISOString(),
      preferences: { bookingReminders: true },
      avatar: ''
    };
  });
}

function demoDate(offset) {
  const date = new Date(`${todayStr()}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function demoTimestamp(dayOffset, hour) {
  return new Date(`${demoDate(dayOffset)}T${pad(hour)}:00:00+08:00`).toISOString();
}

function completedDemoSession(id, date, startHour, playerIds, history = []) {
  const session = {
    id,
    date,
    startHour,
    players: playerIds.slice(),
    paidPlayers: playerIds.slice(),
    roundWinners: {},
    results: [],
    status: 'Completed',
    price: 100,
    schedule: []
  };
  session.schedule = buildOpenPlaySchedule(playerIds, session, [...history, session]);
  session.results = session.schedule.map((match, index) => ({
    slot: match.slot,
    players: match.players,
    teams: match.teams,
    winners: match.teams[index % 2]
  }));
  return session;
}

function demoRevenueSamples(players, items, date, history = [], startHour = 13, itemId = 'i3', quantity = 3) {
  const item = items.find(entry => entry.id === itemId);
  if (!item || !players.length) return null;
  return {
    order: {
      id: `demo-order-revenue-${date}`,
      userId: players[0].id,
      items: [{ id: item.id, name: item.name, type: item.type, price: item.price, qty: quantity }],
      total: item.price * quantity,
      status: 'Received / Completed',
      created: new Date(`${date}T${pad(startHour + 1)}:00:00+08:00`).toISOString()
    },
    session: completedDemoSession(
      `demo-openplay-revenue-${date}`,
      date,
      startHour,
      players.map(player => player.id),
      history
    )
  };
}

function adjustDemoLeaderboardTies(users, sessions) {
  const demoSessions = sessions.filter(session =>
    /^demo-openplay-(?:completed|revenue)-/.test(session.id) && session.status === 'Completed');
  const getTieCount = () => {
    const stats = Object.fromEntries(users
      .filter(user => user.role === 'user')
      .map(user => [user.id, { wins: 0, matches: 0 }]));
    sessions.forEach(session => (session.results || []).forEach(result => {
      (result.players || []).forEach(id => { if (stats[id]) stats[id].matches += 1; });
      (result.winners || []).forEach(id => { if (stats[id]) stats[id].wins += 1; });
    }));
    const names = Object.fromEntries(users.map(user => [user.id, user.name]));
    const leaders = Object.keys(stats).sort((a, b) =>
      (stats[b].wins - stats[a].wins) ||
      (stats[b].matches - stats[a].matches) ||
      names[a].localeCompare(names[b])
    ).slice(0, 5);
    let ties = 0;
    leaders.forEach((id, index) => {
      if (leaders.slice(index + 1).some(other =>
        stats[id].wins === stats[other].wins && stats[id].matches === stats[other].matches)) ties += 1;
    });
    return ties;
  };

  const maxAdjustments = demoSessions.reduce((total, session) => total + (session.results || []).length, 0);
  for (let attempt = 0; attempt < maxAdjustments; attempt += 1) {
    const currentTies = getTieCount();
    if (!currentTies) return;
    let bestFlip = null;
    let bestTieCount = currentTies;
    demoSessions.forEach(session => (session.results || []).forEach(result => {
      if (!Array.isArray(result.teams) || result.teams.length !== 2 || !Array.isArray(result.winners)) return;
      const winnerIndex = result.teams.findIndex(team =>
        Array.isArray(team) && team.some(id => result.winners.includes(id)));
      if (winnerIndex < 0 || !Array.isArray(result.teams[1 - winnerIndex])) return;
      const originalWinners = result.winners;
      result.winners = result.teams[1 - winnerIndex].slice();
      const tieCount = getTieCount();
      result.winners = originalWinners;
      if (tieCount < bestTieCount) {
        bestTieCount = tieCount;
        bestFlip = { result, winners: result.teams[1 - winnerIndex].slice() };
      }
    }));
    if (!bestFlip) return;
    bestFlip.result.winners = bestFlip.winners;
  }
}

function initialItems() {
  return [
    { id: 'i1', name: 'Bottled Water', type: 'beverage', price: 20, stock: 50 },
    { id: 'i2', name: 'Sports Drink', type: 'beverage', price: 45, stock: 40 },
    { id: 'i3', name: 'Iced Tea', type: 'beverage', price: 35, stock: 40 },
    { id: 'i4', name: 'Cold Brew Coffee', type: 'beverage', price: 60, stock: 30 },
    { id: 'i5', name: 'Paddle', type: 'rental', price: 50, stock: 10 },
    { id: 'i6', name: 'Pickleball', type: 'rental', price: 20, stock: 20 },
    { id: 'i7', name: 'Knee Support', type: 'rental', price: 30, stock: 8 },
    { id: 'i8', name: 'Protective Eyewear', type: 'rental', price: 30, stock: 8 },
    { id: 'i9', name: 'Wristband & Headband Set', type: 'rental', price: 15, stock: 15 }
  ];
}

function hasInitialItems(items) {
  const initial = initialItems();
  return Array.isArray(items)
    && items.length === initial.length
    && initial.every((item, index) =>
      ['id', 'name', 'type', 'price', 'stock'].every(key => items[index][key] === item[key]));
}

function seed() {
  const players = initialPlayers();
  if (isDemoDataGenerationStopped()) {
    const items = initialItems();
    const revenuePlans = [
      [-26, 18, 'i2', 2],
      [-19, 13, 'i4', 2],
      [-12, 6, 'i1', 5],
      [-6, 18, 'i3', 3],
      [-5, 13, 'i1', 5],
      [-4, 13, 'i2', 2],
      [-3, 18, 'i4', 2],
      [-2, 6, 'i3', 4],
      [-1, 13, 'i3', 3]
    ];
    const revenueSamples = revenuePlans
      .map(([offset, startHour, itemId, quantity]) =>
        demoRevenueSamples(players, items, demoDate(offset), [], startHour, itemId, quantity))
      .filter(Boolean);
    revenueSamples.forEach(sample => sample.order.items.forEach(line => {
      items.find(item => item.id === line.id).stock -= line.qty;
    }));
    return {
      settings: {
        hourRate: 200,
        dayRate: 800,
        playerSeedVersion: PLAYER_SEED_VERSION,
        openPlayScheduleVersion: OPENPLAY_SCHEDULE_VERSION,
        openPlayTimeVersion: OPENPLAY_TIME_VERSION,
        demoBookingTimeVersion: DEMO_BOOKING_TIME_VERSION,
        demoDataVersion: 10
      },
      users: [
        { id: 'owner', role: 'owner', name: 'dnkq Owner', caption: '', contact: '09000000000', username: 'owner', password: 'owner123', joined: new Date().toISOString(), preferences: { bookingReminders: true }, avatar: '' },
        ...players
      ],
      bookings: [],
      orders: revenueSamples.map(sample => sample.order),
      inquiries: [],
      openplays: revenueSamples.map(sample => sample.session),
      items
    };
  }
  const playerIds = players.map(player => player.id);
  const completedSessions = [];
  [[-26, 18], [-19, 13], [-12, 6], [-6, 18], [-5, 13], [-4, 13], [-3, 18], [-2, 6], [-1, 13]]
    .forEach(([dayOffset, startHour]) => {
    completedSessions.push(completedDemoSession(
      `demo-openplay-completed-${dayOffset}`,
      demoDate(dayOffset),
      startHour,
      playerIds,
      completedSessions
    ));
  });
  adjustDemoLeaderboardTies(players, completedSessions);
  const completedSession = completedSessions[completedSessions.length - 1];
  const fullSession = {
    id: 'demo-openplay-full',
    date: demoDate(1),
    startHour: 6,
    players: playerIds,
    paidPlayers: playerIds,
    roundWinners: {},
    results: [],
    status: 'Open',
    price: 100,
    schedule: []
  };
  fullSession.schedule = buildOpenPlaySchedule(fullSession.players, fullSession, [completedSession]);
  const joinableSession = {
    id: 'demo-openplay-joinable',
    date: demoDate(1),
    startHour: 13,
    players: playerIds.slice(2, 7),
    paidPlayers: playerIds.slice(2, 7),
    roundWinners: {},
    results: [],
    status: 'Open',
    price: 100,
    schedule: []
  };
  const lateSession = {
    id: 'demo-openplay-late',
    date: demoDate(1),
    startHour: 18,
    players: [playerIds[0], playerIds[7]],
    paidPlayers: [playerIds[0], playerIds[7]],
    roundWinners: {},
    results: [],
    status: 'Open',
    price: 100,
    schedule: []
  };
  const items = initialItems();
  const order = (id, userId, lines, dayOffset, status, hour = 14) => ({
    id,
    userId,
    items: lines.map(([itemId, qty]) => {
      const item = items.find(entry => entry.id === itemId);
      return { id: item.id, name: item.name, type: item.type, price: item.price, qty };
    }),
    total: lines.reduce((total, [itemId, qty]) => total + items.find(item => item.id === itemId).price * qty, 0),
    status,
    created: demoTimestamp(dayOffset, hour)
  });
  const bookings = [
    { id: 'demo-booking-past-1', userId: playerIds[0], date: demoDate(-3), type: 'hourly', hours: [6, 7], price: 400, status: 'Booked', created: demoTimestamp(-4, 12) },
    { id: 'demo-booking-past-2', userId: playerIds[1], date: demoDate(-2), type: 'hourly', hours: [13], price: 200, status: 'Booked', created: demoTimestamp(-3, 12) },
    { id: 'demo-booking-tomorrow-1', userId: playerIds[2], date: demoDate(2), type: 'hourly', hours: [13, 14], price: 400, status: 'Booked', created: demoTimestamp(-1, 16) },
    { id: 'demo-booking-future-1', userId: playerIds[3], date: demoDate(2), type: 'hourly', hours: [18], price: 200, status: 'Booked', created: demoTimestamp(-1, 17) },
    { id: 'demo-booking-whole-day', userId: playerIds[4], date: demoDate(3), type: 'whole', hours: Array.from({ length: COURT_CLOSE - COURT_OPEN }, (_, index) => COURT_OPEN + index), price: 800, status: 'Booked', created: demoTimestamp(0, 11) }
  ];
  bookings.push(
    { id: 'demo-booking-future-2', userId: playerIds[5], date: demoDate(2), type: 'hourly', hours: [6], price: 200, status: 'Booked', created: demoTimestamp(0, 14) },
    { id: 'demo-booking-future-3', userId: playerIds[6], date: demoDate(4), type: 'hourly', hours: [13], price: 200, status: 'Booked', created: demoTimestamp(1, 14) },
    { id: 'demo-booking-future-4', userId: playerIds[7], date: demoDate(5), type: 'hourly', hours: [18], price: 200, status: 'Booked', created: demoTimestamp(1, 15) },
    { id: 'demo-booking-today', userId: playerIds[0], date: demoDate(4), type: 'hourly', hours: [18], price: 200, status: 'Booked', created: demoTimestamp(0, 17) }
  );
  const todayOpenPlaySessions = OPENPLAY_START_HOURS
    .map((startHour, index) => {
      const date = todayStr();
      const unavailable = hasOpenPlayStarted(date, startHour)
        || openPlayTimeConflict(date, startHour, [], bookings);
      return {
        id: 'op-' + date + '-' + index,
        date,
        startHour,
        players: [],
        paidPlayers: [],
        roundWinners: {},
        results: [],
        status: unavailable ? 'Unavailable' : 'Open',
        price: 100,
        schedule: []
      };
    });
  const seededOpenPlays = [
    ...completedSessions,
    fullSession,
    joinableSession,
    lateSession,
    ...todayOpenPlaySessions
  ];
  const openPlayRevenueByDate = new Map();
  seededOpenPlays.forEach(session => {
    const paidCount = new Set(session.paidPlayers || []).size;
    openPlayRevenueByDate.set(
      session.date,
      (openPlayRevenueByDate.get(session.date) || 0) + paidCount * Number(session.price ?? 100)
    );
  });
  const orderCandidates = [
    order('demo-order-past-7', playerIds[0], [['i2', 2]], -26, 'Received / Completed', 19),
    order('demo-order-past-8', playerIds[1], [['i4', 2]], -19, 'Received / Completed', 14),
    order('demo-order-past-9', playerIds[2], [['i1', 5]], -12, 'Received / Completed', 7),
    order('demo-order-past-10', playerIds[3], [['i3', 3]], -6, 'Received / Completed', 19),
    order('demo-order-past-1', playerIds[1], [['i1', 2], ['i5', 1]], -5, 'Received / Completed', 14),
    order('demo-order-past-2', playerIds[2], [['i2', 1], ['i6', 2]], -3, 'Received / Completed', 19),
    order('demo-order-past-3', playerIds[0], [['i3', 2], ['i1', 2]], -1, 'Received / Completed', 14),
    order('demo-order-past-4', playerIds[3], [['i4', 1], ['i8', 1]], -2, 'Received / Completed', 7),
    order('demo-order-past-5', playerIds[4], [['i3', 2], ['i7', 1]], -4, 'Received / Completed', 14),
    order('demo-order-past-6', playerIds[7], [['i1', 1]], -2, 'Received / Completed', 7),
    order('demo-order-pending-1', playerIds[5], [['i1', 1], ['i5', 1]], 1, 'Pending', 14),
    order('demo-order-pending-2', playerIds[6], [['i2', 1], ['i8', 1]], 1, 'Pending', 14),
    order('demo-order-pending-3', playerIds[0], [['i2', 1], ['i5', 1]], 1, 'Pending', 14)
  ];
  const seededOrders = [];
  const ordersRevenueByDate = new Map();
  const cappedOrderDates = new Set();
  orderCandidates.forEach(candidate => {
    const created = new Date(candidate.created);
    if (!Number.isFinite(created.getTime())) return;
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(created);
    const part = type => parts.find(item => item.type === type)?.value;
    const date = `${part('year')}-${part('month')}-${part('day')}`;
    if (cappedOrderDates.has(date)) return;
    const openPlayRevenue = openPlayRevenueByDate.get(date) || 0;
    const nextOrderRevenue = (ordersRevenueByDate.get(date) || 0) + candidate.total;
    if (!openPlayRevenue || nextOrderRevenue > openPlayRevenue * 0.35) {
      cappedOrderDates.add(date);
      return;
    }
    ordersRevenueByDate.set(date, nextOrderRevenue);
    seededOrders.push(candidate);
  });
  seededOrders.forEach(seededOrder => {
    seededOrder.items.forEach(line => {
      if (line.type !== 'rental' || seededOrder.status === 'Pending') {
        items.find(item => item.id === line.id).stock -= line.qty;
      }
    });
  });

  return {
    settings: { hourRate: 200, dayRate: 800, playerSeedVersion: PLAYER_SEED_VERSION, openPlayScheduleVersion: OPENPLAY_SCHEDULE_VERSION, openPlayTimeVersion: OPENPLAY_TIME_VERSION, demoBookingTimeVersion: DEMO_BOOKING_TIME_VERSION, demoDataVersion: 10 },
    users: [
      { id: 'owner', role: 'owner', name: 'dnkq Owner', caption: '', contact: '09000000000', username: 'owner', password: 'owner123', joined: new Date().toISOString(), preferences: { bookingReminders: true }, avatar: '' },
      ...players
    ],
    bookings,
    orders: seededOrders,
    inquiries: [],
    openplays: seededOpenPlays,
    items
  };
}

function loadDB() {
  try {
    const raw = localStorage.getItem(DB_KEY);
    if (raw) {
      const d = JSON.parse(raw);
      if (d && Array.isArray(d.users)) {
        d.settings = d.settings || { hourRate: 200, dayRate: 1500 };
        d.settings.dayRate = 800;
        d.inquiries = Array.isArray(d.inquiries) ? d.inquiries : [];
        d.openplays = Array.isArray(d.openplays) ? d.openplays : [];
        if (Number(d.settings.playerSeedVersion || 0) < PLAYER_SEED_VERSION) {
          const removedPlayerIds = new Set(d.users
            .filter(user => user.role === 'user' && /^demo-player-(?:09|1[0-6])$/.test(user.id))
            .map(user => user.id));
          d.users = d.users.filter(user => !removedPlayerIds.has(user.id));
          initialPlayers().forEach(player => {
            if (!d.users.some(user => user.id === player.id)) d.users.push(player);
          });
          const validUserIds = new Set(d.users.map(user => user.id));
          d.openplays.forEach(session => {
            const previousPlayers = Array.isArray(session.players) ? session.players : [];
            session.players = [...new Set(previousPlayers)]
              .filter(id => validUserIds.has(id))
              .slice(0, OPENPLAY_CAPACITY);
            session.paidPlayers = (session.paidPlayers || []).filter(id => session.players.includes(id));
            session.results = (session.results || []).filter(result =>
              Array.isArray(result.players) && result.players.every(id => session.players.includes(id)));
            if (session.players.length !== previousPlayers.length) session.results = [];
            session.roundWinners = {};
            session.schedule = [];
          });
          d.settings.playerSeedVersion = PLAYER_SEED_VERSION;
        }
        if (Number(d.settings.openPlayScheduleVersion || 0) < OPENPLAY_SCHEDULE_VERSION) {
          d.openplays.forEach(session => {
            if (session.status !== 'Completed') {
              session.schedule = [];
              session.roundWinners = {};
            }
          });
          d.settings.openPlayScheduleVersion = OPENPLAY_SCHEDULE_VERSION;
        }
        d.openplays.forEach(s => {
          if (!('startHour' in s)) s.startHour = COURT_OPEN;
          if (!('paidPlayers' in s)) s.paidPlayers = [];
          if (!('roundWinners' in s)) s.roundWinners = {};
          if (!('results' in s)) s.results = [];
          if (!('price' in s)) s.price = 100;
          delete s.format;
          s.players = [...new Set(s.players || [])].slice(0, OPENPLAY_CAPACITY);
          s.paidPlayers = s.paidPlayers.filter(id => s.players.includes(id));
          s.results = Array.isArray(s.results) ? s.results : [];
          s.schedule = Array.isArray(s.schedule) ? s.schedule : [];
          if (s.status !== 'Completed' && isPastOpenPlaySlot(s.date, Number(s.startHour))) s.status = 'Unavailable';
          if (s.status !== 'Completed' && s.players.length === OPENPLAY_CAPACITY && !s.schedule.length && !s.results.length) {
            s.schedule = buildOpenPlaySchedule(s.players, s, d.openplays);
          }
        });
        if (Number(d.settings.openPlayTimeVersion || 0) < OPENPLAY_TIME_VERSION) {
          d.openplays.forEach(session => {
            if (session.id === 'demo-openplay-full' && Number(session.startHour) === 10) session.startHour = 6;
            if (session.id === 'demo-openplay-joinable' && Number(session.startHour) === 14) session.startHour = 13;
          });
          migrateLegacyOpenPlayTimes(d.openplays);
          d.openplays = d.openplays.filter(session =>
            session.status === 'Completed'
            || OPENPLAY_START_HOURS.includes(Number(session.startHour))
            || session.players.length > 0
            || session.results.length > 0);
          d.settings.openPlayTimeVersion = OPENPLAY_TIME_VERSION;
          try {
            localStorage.setItem(DB_KEY, JSON.stringify(d));
          } catch (error) {
            console.error('Could not save updated OpenPlay times:', error);
          }
        }
        const sampleHours = new Map([
          ['demo-booking-past-1', [6, 7]],
          ['demo-booking-past-2', [13]],
          ['demo-booking-tomorrow-1', [13, 14]],
          ['demo-booking-future-1', [18]],
          ['demo-booking-future-2', [6]],
          ['demo-booking-future-3', [13]],
          ['demo-booking-future-4', [18]],
          ['demo-booking-today', [18]]
        ]);
        const demoBookingIds = new Set([...sampleHours.keys(), 'demo-booking-whole-day']);
        let demoBookingTimesChanged = false;
        if (Number(d.settings.demoBookingTimeVersion || 0) < DEMO_BOOKING_TIME_VERSION) {
          if (!isDemoDataGenerationStopped()) {
            (d.bookings || []).forEach(booking => {
              const hours = sampleHours.get(booking.id);
              if (hours) {
                booking.hours = hours.slice();
                demoBookingTimesChanged = true;
              }
            });
          }
          d.settings.demoBookingTimeVersion = DEMO_BOOKING_TIME_VERSION;
          demoBookingTimesChanged = demoBookingTimesChanged || !isDemoDataGenerationStopped();
        }
        const openPlayDateLimit = demoDate(1);
        const nextAvailableDate = demoDate(2);
        (d.bookings || []).forEach(booking => {
          if (isDemoDataGenerationStopped()
              || !demoBookingIds.has(booking.id)
              || booking.status !== 'Booked'
              || booking.date < todayStr()
              || booking.date > openPlayDateLimit) return;
          if (booking.type === 'whole') {
            const date = nextDemoWholeDayDate(nextAvailableDate, d.bookings || [], d.openplays, booking);
            if (date) {
              booking.date = date;
              demoBookingTimesChanged = true;
            } else {
              console.error('Could not find an available date for the whole-day demo reservation.');
            }
            return;
          }
          if (!bookingOverlapsOpenPlayWindow(booking)) return;
          const duration = Array.isArray(booking.hours) && booking.hours.length ? booking.hours.length : 1;
          const window = nextDemoReservationWindow(
            nextAvailableDate,
            duration,
            d.bookings || [],
            d.openplays,
            booking,
            Number(booking.hours[0])
          );
          if (window) {
            booking.date = window.date;
            booking.hours = window.hours;
            demoBookingTimesChanged = true;
          } else {
            console.error('Could not find an available time for the demo reservation.');
          }
        });
        if (demoBookingTimesChanged) {
          try {
            localStorage.setItem(DB_KEY, JSON.stringify(d));
          } catch (error) {
            console.error('Could not save updated demo reservation times:', error);
          }
        }
        if (!isDemoDataGenerationStopped()) {
          [todayStr(), demoDate(1)].forEach(date => {
            OPENPLAY_START_HOURS.forEach((startHour, index) => {
              const existing = d.openplays.find(session =>
                session.date === date && Number(session.startHour) === startHour);
              if (existing) return;
              const unavailable = hasOpenPlayStarted(date, startHour)
                || openPlayTimeConflict(date, startHour, d.openplays, d.bookings || []);
              d.openplays.push({
                id: 'op-' + date + '-' + index,
                date,
                startHour,
                players: [],
                paidPlayers: [],
                roundWinners: {},
                results: [],
                status: unavailable ? 'Unavailable' : 'Open',
                price: 100,
                schedule: []
              });
            });
          });
        }
        if (Number(d.settings.demoDataVersion || 0) < 2) {
          const demoPlayerIds = initialPlayers()
            .filter(player => d.users.some(user => user.id === player.id && user.role === 'user'))
            .map(player => player.id);
          if (!isDemoDataGenerationStopped() && demoPlayerIds.length === OPENPLAY_CAPACITY) {
            const orderDates = new Set((d.orders || [])
              .filter(order => /^demo-order-past-/.test(order.id) && order.status === 'Received / Completed')
              .map(order => {
                const created = new Date(order.created);
                if (!Number.isFinite(created.getTime())) return '';
                const parts = new Intl.DateTimeFormat('en-US', {
                  timeZone: 'Asia/Manila',
                  year: 'numeric',
                  month: '2-digit',
                  day: '2-digit'
                }).formatToParts(created);
                const value = type => parts.find(part => part.type === type)?.value;
                return `${value('year')}-${value('month')}-${value('day')}`;
              })
              .filter(Boolean));

            [...orderDates].sort().forEach(date => {
              const alreadyCompleted = d.openplays.some(session =>
                session.date === date && session.status === 'Completed');
              if (alreadyCompleted) return;

              const startHour = OPENPLAY_START_HOURS.find(hour => {
                const bookingConflict = (d.bookings || []).some(booking =>
                  booking.date === date
                  && booking.status !== 'Cancelled'
                  && Array.isArray(booking.hours)
                  && booking.hours.some(bookedHour => bookedHour >= hour && bookedHour < hour + OPENPLAY_DURATION_HOURS));
                const sessionConflict = d.openplays.some(session =>
                  session.date === date
                  && Number(session.startHour) < hour + OPENPLAY_DURATION_HOURS
                  && Number(session.startHour) + OPENPLAY_DURATION_HOURS > hour);
                return !bookingConflict && !sessionConflict;
              });
              if (startHour === undefined) return;

              const session = completedDemoSession(
                `demo-openplay-revenue-${date}`,
                date,
                startHour,
                demoPlayerIds,
                d.openplays.filter(existing => existing.status === 'Completed')
              );
              d.openplays.push(session);
            });
          }
          d.settings.demoDataVersion = 2;
        }
        if (Number(d.settings.demoDataVersion || 0) < 3) {
          adjustDemoLeaderboardTies(d.users, d.openplays);
          d.settings.demoDataVersion = 3;
          try {
            localStorage.setItem(DB_KEY, JSON.stringify(d));
          } catch (error) {
            console.error('Could not save updated demo results:', error);
          }
        }
        if (Number(d.settings.demoDataVersion || 0) < 4) {
          const demoPlayers = initialPlayers()
            .filter(player => d.users.some(user => user.id === player.id && user.role === 'user'));
          const revenueDate = demoDate(-1);
          const samples = demoPlayers.length === OPENPLAY_CAPACITY
            ? demoRevenueSamples(demoPlayers, Array.isArray(d.items) ? d.items : [], revenueDate,
              d.openplays.filter(session => session.status === 'Completed'))
            : null;
          if (samples) {
            const hasCompletedDemoOrder = (d.orders || []).some(order => {
              if (!/^demo-order-/.test(order.id) || order.status !== 'Received / Completed') return false;
              const created = new Date(order.created);
              if (!Number.isFinite(created.getTime())) return false;
              const parts = new Intl.DateTimeFormat('en-US', {
                timeZone: 'Asia/Manila',
                year: 'numeric',
                month: '2-digit',
                day: '2-digit'
              }).formatToParts(created);
              const value = type => parts.find(part => part.type === type)?.value;
              return `${value('year')}-${value('month')}-${value('day')}` === revenueDate;
            });
            if (!hasCompletedDemoOrder) {
              d.orders = Array.isArray(d.orders) ? d.orders : [];
              d.orders.push(samples.order);
              const item = d.items.find(entry => entry.id === 'i3');
              if (item && item.type !== 'rental' && Number.isFinite(item.stock)) item.stock -= 3;
            }
            const hasCompletedDemoOpenPlay = d.openplays.some(session =>
              /^demo-openplay-/.test(session.id)
              && session.date === revenueDate
              && session.status === 'Completed');
            if (!hasCompletedDemoOpenPlay) d.openplays.push(samples.session);
          }
          d.settings.demoDataVersion = 4;
          try {
            localStorage.setItem(DB_KEY, JSON.stringify(d));
          } catch (error) {
            console.error('Could not save updated demo revenue data:', error);
          }
        }
        if (Number(d.settings.demoDataVersion || 0) < 6) {
          const openPlayPlayerIds = [...new Set(d.users
            .filter(user => user.role === 'user')
            .map(user => user.id))]
            .slice(0, OPENPLAY_CAPACITY);
          if (openPlayPlayerIds.length >= OPENPLAY_MIN_PLAYERS) {
            const revenueDates = new Set((d.orders || [])
              .filter(order => /^demo-order-(?:past-|revenue-)/.test(order.id)
                && order.status === 'Received / Completed')
              .map(order => {
                const created = new Date(order.created);
                if (!Number.isFinite(created.getTime())) return '';
                const parts = new Intl.DateTimeFormat('en-US', {
                  timeZone: 'Asia/Manila',
                  year: 'numeric',
                  month: '2-digit',
                  day: '2-digit'
                }).formatToParts(created);
                const value = type => parts.find(part => part.type === type)?.value;
                return `${value('year')}-${value('month')}-${value('day')}`;
              })
              .filter(Boolean));

            revenueDates.forEach(date => {
              const hasOpenPlayRevenue = d.openplays.some(session =>
                session.date === date
                && new Set(Array.isArray(session.paidPlayers) ? session.paidPlayers : []).size > 0
                && Number(session.price ?? 100) > 0);
              if (hasOpenPlayRevenue) return;
              d.openplays.push(completedDemoSession(
                `demo-openplay-revenue-${date}-v6`,
                date,
                13,
                openPlayPlayerIds,
                d.openplays.filter(session => session.status === 'Completed')
              ));
            });
          }
          d.settings.demoDataVersion = 6;
          try {
            localStorage.setItem(DB_KEY, JSON.stringify(d));
          } catch (error) {
            console.error('Could not save completed demo OpenPlay revenue:', error);
          }
        }
        if (Number(d.settings.demoDataVersion || 0) < 10) {
          const seededDataExists = (d.orders || []).some(order => /^demo-order-/.test(order.id))
            || d.openplays.some(session => /^demo-openplay-/.test(session.id));
          if (seededDataExists) {
            const previousDemoOrders = (d.orders || []).filter(order => /^demo-order-/.test(order.id));
            const nextDemoData = seed();
            const consumedStock = orders => {
              const consumed = new Map();
              orders.forEach(order => (order.items || []).forEach(line => {
                if (line.type !== 'rental' || order.status === 'Pending') {
                  consumed.set(line.id, (consumed.get(line.id) || 0) + Number(line.qty || 0));
                }
              }));
              return consumed;
            };
            const previousConsumption = consumedStock(previousDemoOrders);
            const nextConsumption = consumedStock(nextDemoData.orders);
            (Array.isArray(d.items) ? d.items : []).forEach(item => {
              const difference = (previousConsumption.get(item.id) || 0) - (nextConsumption.get(item.id) || 0);
              if (Number.isFinite(item.stock)) item.stock = Math.max(0, item.stock + difference);
            });
            d.orders = [
              ...(d.orders || []).filter(order => !/^demo-order-/.test(order.id)),
              ...nextDemoData.orders
            ];
            d.openplays = [
              ...d.openplays.filter(session => !/^demo-openplay-/.test(session.id)),
              ...nextDemoData.openplays.filter(session => /^demo-openplay-/.test(session.id))
            ];
          }
          d.settings.demoDataVersion = 10;
          try {
            localStorage.setItem(DB_KEY, JSON.stringify(d));
          } catch (error) {
            console.error('Could not save updated demo order and OpenPlay data:', error);
          }
        }
        const seededPlayerPasswords = new Map(initialPlayers().map(player => [player.id, player.password]));
        d.users.forEach(u => {
          if (!('avatar' in u)) u.avatar = '';
          if (typeof u.caption !== 'string') u.caption = '';
          if (!u.preferences || typeof u.preferences !== 'object') u.preferences = {};
          if (typeof u.preferences.bookingReminders !== 'boolean') u.preferences.bookingReminders = true;
          const seededPlayerPassword = u.role === 'user' ? seededPlayerPasswords.get(u.id) : null;
          const isSeededOwner = u.id === 'owner' && u.role === 'owner';
          if (typeof u.password !== 'string' && (seededPlayerPassword || isSeededOwner)) {
            u.password = seededPlayerPassword || 'owner123';
            delete u.passwordHash;
            delete u.passwordSalt;
          }
        });
        const builtInIds = new Set(['owner', ...initialPlayers().map(player => player.id)]);
        const unusedBuiltInInstall = !d.settings.demoDataVersion
          && !isDemoDataGenerationStopped()
          && d.settings.hourRate === 200
          && d.users.length === builtInIds.size
          && d.users.every(user => builtInIds.has(user.id)
            && user.role === (user.id === 'owner' ? 'owner' : 'user'))
          && Array.isArray(d.bookings) && d.bookings.length === 0
          && Array.isArray(d.orders) && d.orders.length === 0
          && d.openplays.every(session => !(session.players || []).length && !(session.results || []).length)
          && hasInitialItems(d.items);
        if (unusedBuiltInInstall) {
          const generated = seed();
          const generatedUsers = new Map(generated.users.map(user => [user.id, user]));
          generated.users = d.users.map(user => {
            const playerNumber = user.id.match(/^demo-player-(\d{2})$/);
            const generatedUser = generatedUsers.get(user.id);
            return playerNumber && user.name === `Player ${playerNumber[1]}`
              ? { ...user, name: generatedUser.name }
              : user;
          });
          generated.settings = { ...generated.settings, ...d.settings, openPlayTimeVersion: OPENPLAY_TIME_VERSION, demoBookingTimeVersion: DEMO_BOOKING_TIME_VERSION, demoDataVersion: 10 };
          try {
            localStorage.setItem(DB_KEY, JSON.stringify(generated));
          } catch (error) {
            console.error('Could not save generated application data:', error);
          }
          return generated;
        }
        return d;
      }
    }
  } catch (e) {}
  const fresh = seed();
  try { localStorage.setItem(DB_KEY, JSON.stringify(fresh)); } catch (e) {}
  return fresh;
}
function saveDB() {
  let serialized;
  try {
    serialized = JSON.stringify(db);
    localStorage.setItem(DB_KEY, serialized);
  } catch (e) {
    toast('Could not save your data in this browser.', 'error');
  }
  if (!serialized || !mysqlAvailable) return Promise.resolve();

  const request = stateSaveQueue.then(async () => {
    if (!mysqlAvailable) return;
    const response = await fetch('/api/state', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: JSON.parse(serialized) })
    });
    if (!response.ok) throw new Error('MySQL returned HTTP ' + response.status);
  });
  stateSaveQueue = request.catch(error => {
    mysqlAvailable = false;
    toast('Could not save your data to MySQL. Changes are only saved in this browser.', 'error');
    console.error('MySQL save failed:', error);
  });
  return stateSaveQueue;
}

let db = loadDB();
let me = null;            // the logged-in user
let page = 'dashboard';   // the page being shown
const state = {           // temporary screen state
  resDate: todayStr(), resMode: 'slots', selHours: [],
  cart: {}, userFilter: '', resFilter: '', openplaySessionId: '', openplayDate: todayStr(),
  revenueGrouping: 'daily'
};
if (db.settings.demoDataVersion) state.openplayDate = demoDate(1);

const bSort = (a, b) => (a.date + pad(a.hours[0])).localeCompare(b.date + pad(b.hours[0]));
function bEnd(b) { return new Date(b.date + 'T' + pad(Math.max(...b.hours) + 1) + ':00:00'); }
function bStatus(b) {
  if (b.status === 'Cancelled') return 'Cancelled';
  const endDate = b.date + 'T' + pad(Math.max(...b.hours) + 1) + ':00:00+08:00';
  return new Date(endDate) < new Date() ? 'Completed' : 'Booked';
}
function takenHours(date) {
  const set = new Set();
  db.bookings.filter(b => b.date === date && b.status !== 'Cancelled').forEach(b => b.hours.forEach(h => set.add(h)));
  return set;
}
function isPast(date, h) {
  const t = todayStr();
  const now = philippineTimeNow();
  return date < t || (date === t && h <= now.hour);
}
function openPlayElapsedMinutes(date, startHour) {
  const now = philippineTimeNow();
  if (date < now.date) return OPENPLAY_DURATION;
  if (date > now.date) return -1;
  return (now.hour - startHour) * 60 + now.minute;
}
function hasOpenPlayStarted(date, startHour) {
  return openPlayElapsedMinutes(date, startHour) >= 0;
}
function isPastOpenPlaySlot(date, startHour) {
  return openPlayElapsedMinutes(date, startHour) >= OPENPLAY_DURATION;
}
function canJoinOpenPlay(session) {
  return Boolean(session)
    && session.status === 'Open'
    && OPENPLAY_START_HOURS.includes(Number(session.startHour))
    && session.date <= demoDate(1)
    && !openPlaySessionHasCourtConflict(session)
    && openPlayElapsedMinutes(session.date, Number(session.startHour)) < OPENPLAY_JOIN_WINDOW_MINUTES;
}
function openPlaySessionHasCourtConflict(session) {
  return openPlayTimeConflict(
    session.date,
    Number(session.startHour),
    db.openplays.filter(candidate => candidate !== session),
    db.bookings
  );
}
function firstOpenPlayMatchSlot(date, startHour) {
  const elapsed = Math.max(0, openPlayElapsedMinutes(date, startHour));
  return Math.min(OPENPLAY_MATCH_COUNT + 1, Math.ceil(elapsed / OPENPLAY_MATCH_MINUTES) + 1);
}
function refreshOpenPlayAvailability() {
  if (!db) return;
  let changed = false;
  db.openplays.forEach(session => {
    const ended = isPastOpenPlaySlot(session.date, Number(session.startHour));
    const unavailable = ended || openPlaySessionHasCourtConflict(session);
    if (session.status === 'Unavailable' && !unavailable) {
      session.status = 'Open';
      changed = true;
    } else if (session.status !== 'Completed' && session.status !== 'Unavailable' && unavailable) {
      session.status = 'Unavailable';
      changed = true;
    }
    if (session.status === 'Open' && session.players.length >= OPENPLAY_MIN_PLAYERS
        && !session.schedule.length && hasOpenPlayStarted(session.date, Number(session.startHour))) {
      const firstSlot = firstOpenPlayMatchSlot(session.date, Number(session.startHour));
      if (firstSlot <= OPENPLAY_MATCH_COUNT) {
        session.schedule = buildOpenPlaySchedule(session.players, session, db.openplays, firstSlot);
        changed = true;
      }
    }
  });
  if (changed) saveDB();
}
function userName(id) {
  const u = db.users.find(x => x.id === id);
  return u ? u.name : 'Deleted user';
}
function userAvatar(id, size = '') {
  const u = db.users.find(x => x.id === id);
  return u && u.avatar
    ? `<img class="avatar ${size}" src="${esc(u.avatar)}" alt="${esc(u.name)}">`
    : `<span class="avatar ${size}">${esc((u ? u.name : '?').charAt(0).toUpperCase())}</span>`;
}
function openPlayPlayers(session) {
  return session.players.map(id => db.users.find(u => u.id === id)).filter(Boolean);
}
function buildOpenPlaySchedule(playerIds, session, historicalSessions = [session], firstSlot = 1, preservedMatches = []) {
  if (!session || playerIds.length < OPENPLAY_MIN_PLAYERS) return [];
  const stats = openPlayHistoricalStats(playerIds, historicalSessions);
  const history = openPlayHistory(session);
  const pairKey = (first, second) => [first, second].sort().join('|');
  const appearances = Object.fromEntries(playerIds.map(id => [id, 0]));
  const partners = { ...history.partners };
  const opponents = { ...history.opponents };
  const resultSlots = new Set((session.results || []).map(result => Number(result.slot)));
  const fixedMatches = new Map(preservedMatches.map(match => [Number(match.slot), match]));
  const shuffle = values => {
    const shuffled = values.slice();
    for (let index = shuffled.length - 1; index > 0; index -= 1) {
      const swapIndex = Math.floor(Math.random() * (index + 1));
      [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
    }
    return shuffled;
  };
  const schedule = preservedMatches.slice();
  preservedMatches.forEach(match => {
    (match.players || []).forEach(id => {
      if (Object.prototype.hasOwnProperty.call(appearances, id)) appearances[id] += 1;
    });
    if (resultSlots.has(Number(match.slot))) return;
    (match.teams || []).forEach(team => {
      if (team.length === 2) {
        const key = pairKey(team[0], team[1]);
        partners[key] = (partners[key] || 0) + 1;
      }
    });
    if ((match.teams || []).length === 2) {
      match.teams[0].forEach(first => match.teams[1].forEach(second => {
        const key = pairKey(first, second);
        opponents[key] = (opponents[key] || 0) + 1;
      }));
    }
  });

  for (let slot = firstSlot; slot <= OPENPLAY_MATCH_COUNT; slot += 1) {
    if (fixedMatches.has(slot)) continue;
    const selected = shuffle(playerIds)
      .sort((first, second) => appearances[first] - appearances[second])
      .slice(0, 4);
    const [a, b, c, d] = selected;
    const partitions = shuffle([
      [[a, b], [c, d]],
      [[a, c], [b, d]],
      [[a, d], [b, c]]
    ]);
    const partitionScore = teams => {
      const repeatedPartners = teams.reduce((sum, team) => sum + (partners[pairKey(team[0], team[1])] || 0), 0);
      const repeatedOpponents = teams[0].reduce((sum, first) =>
        sum + teams[1].reduce((teamSum, second) => teamSum + (opponents[pairKey(first, second)] || 0), 0), 0);
      const teamStrength = teams.map(team =>
        team.reduce((sum, id) => sum + (stats[id].matches ? stats[id].wins / stats[id].matches : 0), 0));
      return repeatedPartners * 10 + repeatedOpponents * 3 + Math.abs(teamStrength[0] - teamStrength[1]);
    };
    const teams = partitions.reduce((best, candidate) =>
      !best || partitionScore(candidate) < partitionScore(best) ? candidate : best, null);

    schedule.push({
      slot,
      minute: (slot - 1) * OPENPLAY_MATCH_MINUTES,
      players: selected,
      teams
    });
    selected.forEach(id => { appearances[id] += 1; });
    teams.forEach(team => { partners[pairKey(team[0], team[1])] = (partners[pairKey(team[0], team[1])] || 0) + 1; });
    teams[0].forEach(first => teams[1].forEach(second => {
      opponents[pairKey(first, second)] = (opponents[pairKey(first, second)] || 0) + 1;
    }));
  }
  return schedule.sort((first, second) => first.slot - second.slot);
}
function rebuildOpenPlaySchedule(session) {
  const firstSlot = firstOpenPlayMatchSlot(session.date, Number(session.startHour));
  const resultSlots = new Set((session.results || []).map(result => Number(result.slot)));
  const selectedSlots = new Set(Object.keys(session.roundWinners || {}).map(Number));
  const fixedMatches = (session.schedule || []).filter(match =>
    Number(match.slot) < firstSlot || resultSlots.has(Number(match.slot)) || selectedSlots.has(Number(match.slot)));
  const knownSlots = new Set(fixedMatches.map(match => Number(match.slot)));
  (session.results || []).forEach(result => {
    const slot = Number(result.slot);
    if (Number.isInteger(slot) && slot > 0 && slot <= OPENPLAY_MATCH_COUNT
        && !knownSlots.has(slot) && Array.isArray(result.players) && Array.isArray(result.teams)) {
      fixedMatches.push({
        slot,
        minute: (slot - 1) * OPENPLAY_MATCH_MINUTES,
        players: result.players,
        teams: result.teams
      });
    }
  });
  session.schedule = buildOpenPlaySchedule(
    session.players,
    session,
    db.openplays,
    firstSlot,
    fixedMatches
  );
  const scheduledSlots = new Set(session.schedule.map(match => String(match.slot)));
  Object.keys(session.roundWinners || {}).forEach(slot => {
    if (!scheduledSlots.has(slot)) delete session.roundWinners[slot];
  });
}
function leaderboardCard() {
  const stats = Object.fromEntries(db.users
    .filter(user => user.role === 'user')
    .map(user => [user.id, { wins: 0, matches: 0 }]));
  db.openplays.forEach(session => (session.results || []).forEach(result => {
    (result.players || []).forEach(id => { if (stats[id]) stats[id].matches += 1; });
    (result.winners || []).forEach(id => { if (stats[id]) stats[id].wins += 1; });
  }));
  const playerIds = Object.keys(stats).sort((a, b) =>
    (stats[b].wins - stats[a].wins) ||
    (stats[b].matches - stats[a].matches) ||
    userName(a).localeCompare(userName(b))
  ).slice(0, 5);
  const rows = playerIds.map((id, index) =>
    `<tr><td>${index + 1}</td><td><div class="player-cell">${openPlayAvatar(id)}<span>${esc(userName(id))}</span></div></td><td>${stats[id].wins}</td><td>${stats[id].matches}</td></tr>`
  ).join('');
  return `<section class="panel dashboard-card leaderboard-card"><h2>Player leaderboard</h2>
    <p class="hint">Top 5 by recorded OpenPlay wins</p>
    ${playerIds.length ? `<div class="table-wrap"><table><thead><tr><th>Rank</th><th>Player</th><th>Wins</th><th>Matches</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="empty">No players to rank yet.</p>'}
  </section>`;
}
function openPlayHistoricalStats(playerIds, sessions) {
  const stats = Object.fromEntries(playerIds.map(id => [id, { wins: 0, matches: 0 }]));
  sessions.forEach(session => (session.results || []).forEach(result => {
    if (Array.isArray(result.players)) {
      result.players.forEach(id => { if (stats[id]) stats[id].matches += 1; });
    }
    if (Array.isArray(result.winners)) {
      result.winners.forEach(id => { if (stats[id]) stats[id].wins += 1; });
    }
  }));
  return stats;
}
function openPlayHistory(session) {
  const partners = {};
  const opponents = {};
  const pairKey = (first, second) => [first, second].sort().join('|');
  (session.results || []).forEach(result => {
    (result.teams || []).forEach(team => {
      if (team.length === 2) partners[pairKey(team[0], team[1])] = (partners[pairKey(team[0], team[1])] || 0) + 1;
    });
    if ((result.teams || []).length === 2) {
      result.teams[0].forEach(first => {
        result.teams[1].forEach(second => {
          opponents[pairKey(first, second)] = (opponents[pairKey(first, second)] || 0) + 1;
        });
      });
    }
  });
  return { partners, opponents };
}
function openPlayAvatar(id) {
  return userAvatar(id, 'small');
}
function userStats(userId) {
  const bk = db.bookings.filter(b => b.userId === userId && b.status !== 'Cancelled');
  const od = db.orders.filter(o => o.userId === userId && o.status !== 'Cancelled');
  let openplayWins = 0, openplayMatches = 0, openplayFees = 0;
  db.openplays.forEach(session => {
    if ((session.paidPlayers || []).includes(userId)) openplayFees += 100;
    (session.results || []).forEach(result => {
      if (result.players.includes(userId)) openplayMatches += 1;
      if (result.winners.includes(userId)) openplayWins += 1;
    });
  });
  let bev = 0, rent = 0;
  od.forEach(o => o.items.forEach(i => { if (i.type === 'beverage') bev += i.qty; else rent += i.qty; }));
  return {
    bookings: bk.length,
    hours: bk.reduce((a, b) => a + b.hours.length, 0),
    wholeDays: bk.filter(b => b.type === 'whole').length,
    orders: od.length, bev, rent, openplayWins, openplayMatches, openplayFees,
    spent: bk.reduce((a, b) => a + b.price, 0) + od.reduce((a, o) => a + o.total, 0) + openplayFees
  };
}
function restoreStock(order, onlyRentals) {
  order.items.forEach(line => {
    const item = db.items.find(i => i.id === line.id);
    if (item && (!onlyRentals || line.type === 'rental')) item.stock += line.qty;
  });
}

const BADGES = [
  { icon: '🎯', name: 'First Serve', desc: 'Reserve the court for the first time', goal: 1, val: s => s.bookings },
  { icon: '🔥', name: 'Regular Player', desc: 'Make 5 reservations', goal: 5, val: s => s.bookings },
  { icon: '⏱️', name: '10 Hour Club', desc: 'Reserve 10 hours of court time', goal: 10, val: s => s.hours },
  { icon: '🏆', name: 'All-Day Champ', desc: 'Rent the court for a whole day', goal: 1, val: s => s.wholeDays },
  { icon: '🥤', name: 'Hydrated', desc: 'Order 5 beverages', goal: 5, val: s => s.bev },
  { icon: '🏓', name: 'OpenPlay Winner', desc: 'Win 1 recorded OpenPlay round', goal: 1, val: s => s.openplayWins },
  { icon: '🏓', name: 'Gear Up', desc: 'Rent a piece of equipment', goal: 1, val: s => s.rent }
];

const MENUS = {
  user: [
    { id: 'dashboard', label: 'Dashboard', icon: '🏠', keys: 'home overview summary welcome' },
    { id: 'profile', label: 'Profile', icon: '👤', keys: 'account name contact password settings' },
    { id: 'reserve', label: 'Reserve court', icon: '📅', keys: 'book booking schedule time slot rent whole day court hour' },
    { id: 'openplay', label: 'OpenPlay', icon: '🏓', keys: 'open play matchmaking doubles leaderboard players session round robin' },
    { id: 'order', label: 'Order & rent', icon: '🛒', keys: 'beverage drink water coffee tea paddle ball equipment rental shop buy' },
    { id: 'records', label: 'My records', icon: '📋', keys: 'history reservations orders bookings receipts cancel' },
    { id: 'contact', label: 'Contact Us', icon: '💬', keys: 'contact support help inquiry suggestion message feedback' },
  ],
  owner: [
    { id: 'dashboard', label: 'Dashboard', icon: '🏠', keys: 'home overview revenue summary today' },
    { id: 'users', label: 'Players', icon: '👥', keys: 'users members information contact accounts registered' },
    { id: 'reservations', label: 'Reservations', icon: '📅', keys: 'bookings schedule court cancel date' },
    { id: 'openplay', label: 'OpenPlay', icon: '🏓', keys: 'open play sessions leaderboard matchmaking' },
    { id: 'orders', label: 'Orders', icon: '🧾', keys: 'beverages rentals pending complete return' },
    { id: 'inventory', label: 'Inventory & rates', icon: '📦', keys: 'items stock prices paddle ball drinks equipment court rate' },
    { id: 'profile', label: 'Profile', icon: '👤', keys: 'account name password settings' },
    { id: 'inquiries', label: 'Inquiries', icon: '✉️', keys: 'inquiries messages suggestions feedback support' }
  ]
};

const V = {};

const stat = (label, value, icon) =>
  `<div class="stat"><span class="stat-icon">${icon}</span><div><p>${label}</p><h3>${value}</h3></div></div>`;

const badge = s => `<span class="badge ${s.replace(/[^A-Za-z]/g, '')}">${s}</span>`;

V.dashboard = () => {
  const firstName = me.name.trim().split(/\s+/)[0] || 'User';
  return `<div class="dashboard-greeting"><h2>Hello, <span>${esc(firstName)}!</span></h2></div>${me.role === 'owner' ? ownerDashboard() : userDashboard()}`;
};

function userDashboard() {
  const s = userStats(me.id);
  const next = db.bookings.filter(b => b.userId === me.id && bStatus(b) === 'Booked').sort(bSort)[0];
  const { hourRate, dayRate } = db.settings;
  const active = db.bookings.filter(b => bStatus(b) === 'Booked').slice(0, 3);
  const upcoming = db.bookings.filter(b => bStatus(b) === 'Booked').sort(bSort).slice(0, 4);
  return `
    <div class="dashboard-grid dashboard-top">
      <section class="panel dashboard-card active-bookings"><div class="section-title"><h2>Active bookings</h2><span class="live-dot"></span></div>
        ${active.length ? active.map(b => `<div class="booking-mini"><strong>${esc(hoursText(b))}</strong><small>${fmtDate(b.date)} · ${esc(userName(b.userId))}</small></div>`).join('') : '<p class="empty">No active bookings.</p>'}
        <button class="btn btn-ball btn-sm" data-action="go" data-page="records">View more</button>
      </section>
      ${leaderboardCard()}
      <section class="panel dashboard-card member-stats"><h2>Member stats</h2>
        <div class="metric-row"><small>Active members</small><strong>${db.users.filter(u => u.role === 'user').length || 0}</strong></div>
        <div class="metric-row"><small>New this week</small><strong>${db.users.filter(u => u.role === 'user').length || 0}</strong></div>
        <button class="btn btn-ball btn-sm" data-action="go" data-page="profile">Access profile</button>
      </section>
    </div>
    <div class="grid grid-4 dashboard-stats">
      ${stat('Reservations', s.bookings, '📅')}${stat('Hours reserved', s.hours, '⏱️')}${stat('Orders', s.orders, '🛒')}${stat('Total spent', peso(s.spent), '💰')}
    </div>
    <div class="dashboard-grid dashboard-bottom">
      <section class="panel dashboard-card"><h2>Upcoming events</h2>${upcoming.length ? upcoming.map(b => `<div class="event-row"><strong>${hoursText(b)}</strong><small>${fmtDate(b.date)}</small></div>`).join('') : '<p class="empty">No upcoming events.</p>'}</section>
      <section class="panel dashboard-card"><h2>Facility status</h2><div class="status-row"><span class="status-dot online"></span><span>Single court</span><small>Available</small></div><div class="status-row"><span class="status-dot online"></span><span>OpenPlay</span><small>Live</small></div><div class="status-row"><span class="status-dot offline"></span><span>Maintenance</span><small>None</small></div></section>
      <section class="panel dashboard-card rates-card"><h2>Court hours and rates</h2><p class="hint">Open daily, ${hourLabel(COURT_OPEN)} – ${hourLabel(COURT_CLOSE)}. One court.</p><strong>${peso(hourRate)} / hour</strong><strong>${peso(dayRate)} / whole day</strong></section>
    </div>`;
}

function ownerDashboard() {
  const players = db.users.filter(u => u.role === 'user');
  const today = todayStr();
  const todays = db.bookings.filter(b => b.date === today && b.status !== 'Cancelled').sort(bSort);
  const pending = db.orders.filter(o => o.status === 'Pending').length;
  return `
    ${ownerRevenueDashboard()}
    <div class="grid grid-3">
      ${stat('Registered players', players.length, '👥')}
      ${stat('Reservations today', todays.length, '📅')}
      ${stat('Pending orders', pending, '🧾')}
    </div>
    ${leaderboardCard()}
    <div class="panel" style="margin-top:22px">
      <h2>Today's court schedule</h2>
      <p class="hint">${fmtDate(today)}</p>
      ${todays.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Time</th><th>Player</th><th>Type</th></tr></thead>
        <tbody>${todays.map(b => `<tr><td>${hoursText(b)}</td><td>${esc(userName(b.userId))}</td><td>${b.type === 'whole' ? 'Whole day' : 'Hourly'}</td></tr>`).join('')}</tbody>
      </table></div>` : '<p class="empty">The court is free today.</p>'}
    </div>`;
}

function ownerRevenueDashboard() {
  const grouping = state.revenueGrouping === 'weekly' ? 'weekly' : 'daily';
  const range = grouping === 'weekly' ? 28 : 7;
  const bucketCount = grouping === 'weekly' ? 4 : 7;
  const today = todayStr();
  const todayUtc = new Date(`${today}T00:00:00Z`);
  const dayMs = 24 * 60 * 60 * 1000;
  const completedOrders = db.orders.filter(order => order.status === 'Received / Completed');
  const orderDate = order => {
    const created = new Date(order.created);
    if (!Number.isFinite(created.getTime())) return '';
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(created);
    const part = type => parts.find(item => item.type === type)?.value;
    return `${part('year')}-${part('month')}-${part('day')}`;
  };
  const revenueEntries = [
    ...db.openplays.map(session => {
      const paidCount = new Set(Array.isArray(session.paidPlayers) ? session.paidPlayers : []).size;
      return {
        date: session.date,
        source: 'openPlay',
        amount: paidCount * Number(session.price ?? 100)
      };
    }),
    ...completedOrders.map(order => ({
      date: orderDate(order),
      source: 'orders',
      amount: Number(order.total)
    }))
  ].filter(entry => /^\d{4}-\d{2}-\d{2}$/.test(entry.date) && Number.isFinite(entry.amount));
  const allTimeRevenue = revenueEntries.reduce((sum, entry) => sum + entry.amount, 0);
  const buckets = Array.from({ length: bucketCount }, (_, index) => {
    const date = new Date(todayUtc);
    const daysBefore = grouping === 'daily' ? range - 1 - index : range - 1 - index * 7;
    date.setUTCDate(date.getUTCDate() - daysBefore);
    return { date: date.toISOString().slice(0, 10), openPlay: 0, orders: 0, total: 0 };
  });

  revenueEntries.forEach(entry => {
    const entryDate = new Date(`${entry.date}T00:00:00Z`);
    const daysAgo = Math.round((todayUtc.getTime() - entryDate.getTime()) / dayMs);
    if (daysAgo < 0 || daysAgo >= range) return;
    const bucketIndex = grouping === 'daily'
      ? range - 1 - daysAgo
      : bucketCount - 1 - Math.floor(daysAgo / 7);
    buckets[bucketIndex][entry.source] += entry.amount;
    buckets[bucketIndex].total += entry.amount;
  });

  const periodRevenue = buckets.reduce((sum, bucket) => sum + bucket.total, 0);
  const series = [
    { key: 'openPlay', label: 'OpenPlay', className: 'openplay' },
    { key: 'orders', label: 'Orders', className: 'orders' }
  ];
  const maxAmount = Math.max(0, ...buckets.map(bucket => bucket.total));
  const labels = buckets.map(bucket => {
    const date = new Date(`${bucket.date}T00:00:00Z`);
    return new Intl.DateTimeFormat('en-PH', {
      timeZone: 'UTC',
      ...(grouping === 'daily' ? { weekday: 'short' } : { month: 'short', day: 'numeric' })
    }).format(date);
  });
  const fullLabels = buckets.map(bucket => {
    const start = new Date(`${bucket.date}T00:00:00Z`);
    const format = options => new Intl.DateTimeFormat('en-PH', { timeZone: 'UTC', ...options }).format(start);
    if (grouping === 'daily') {
      return format({ weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    }
    const end = new Date(start);
    end.setUTCDate(end.getUTCDate() + 6);
    const dateFormat = new Intl.DateTimeFormat('en-PH', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' });
    return `Week of ${dateFormat.format(start)} – ${dateFormat.format(end)}`;
  });
  const plotWidth = Math.max(360, bucketCount * 52);
  const plotHeight = 84;
  const chart = buckets.map((bucket, index) => {
    const accessibleDetails = series.map(item => `${item.label}: ${peso(bucket[item.key])}`).join(', ');
    return `<div class="revenue-column" role="img" tabindex="0" aria-label="${esc(`${fullLabels[index]}. ${accessibleDetails}. Total: ${peso(bucket.total)}`)}">
      <div class="revenue-bar-wrap"><div class="revenue-stack">
        ${series.map(item => {
          const height = maxAmount ? bucket[item.key] / maxAmount * 100 : 0;
          return `<span class="revenue-segment ${item.className}" style="height:${height}%"></span>`;
        }).join('')}
      </div></div><small>${esc(labels[index])}</small>
      <div class="revenue-tooltip" aria-hidden="true">
        <strong>${esc(fullLabels[index])}</strong>
        ${series.map(item => `<span>${item.label}: <b>${peso(bucket[item.key])}</b></span>`).join('')}
        <span class="revenue-tooltip-total">Total: <b>${peso(bucket.total)}</b></span>
      </div>
    </div>`;
  }).join('');
  return `<section class="panel revenue-dashboard" aria-labelledby="revenueDashboardTitle">
    <div class="revenue-dashboard-head">
      <div class="revenue-heading">
        <h3 id="revenueDashboardTitle">Revenue overview</h3>
        <div class="revenue-total"><strong>${peso(allTimeRevenue)}</strong><small>All-time revenue</small></div>
      </div>
      <div class="revenue-controls">
        <div class="revenue-toggle-group" role="group" aria-label="Revenue grouping">
          <button type="button" class="${grouping === 'daily' ? 'active' : ''}" aria-pressed="${grouping === 'daily'}" data-action="setRevenueGrouping" data-grouping="daily">Daily</button>
          <button type="button" class="${grouping === 'weekly' ? 'active' : ''}" aria-pressed="${grouping === 'weekly'}" data-action="setRevenueGrouping" data-grouping="weekly">Weekly</button>
        </div>
      </div>
    </div>
    <div class="revenue-chart-meta">
      <span>${grouping === 'daily' ? 'Last 7 days' : 'Last 4 weeks'}: <strong>${peso(periodRevenue)}</strong></span>
      <div class="revenue-legend">${series.map(item => `<span><i class="${item.className}"></i>${item.label}</span>`).join('')}</div>
    </div>
    <div class="revenue-chart-scroll"><div class="revenue-chart" style="grid-template-columns:repeat(${bucketCount},minmax(0,1fr));min-width:${plotWidth}px;--plot-height:${plotHeight}px">
      ${chart}
    </div></div>
  </section>`;
}

function courtMatrix(date) {
  const hours = [COURT_OPEN, COURT_OPEN + 4, COURT_OPEN + 8, COURT_OPEN + 12];
  return `<div class="court-matrix"><div class="matrix-head"><span>Court</span>${hours.map(h => `<span>${hourLabel(h)}<small>– ${hourLabel(h + 4)}</small></span>`).join('')}</div><div class="matrix-row"><strong>Pickleball Court 1<small>Single court</small></strong>${hours.map(h => {
    const booked = takenHours(date).has(h);
    return `<button type="button" class="matrix-slot ${booked ? 'booked' : 'available'}" ${booked ? 'disabled' : ''}>${booked ? 'Booked' : 'Available'}</button>`;
  }).join('')}</div></div>`;
}
V.reserve = () => {
  const d = state.resDate;
  const taken = takenHours(d);
  const now = philippineTimeNow(), isToday = d === now.date;
  const wholeBlocked = taken.size > 0 || d < now.date || (isToday && now.hour >= COURT_OPEN);
  const mine = db.bookings.filter(b => b.userId === me.id && bStatus(b) === 'Booked').sort(bSort);
  return `<div class="reserve-layout"><section class="panel reserve-calendar"><div class="panel-head"><div><h2>Reserve court for the whole day</h2><p class="hint">Choose one available date to rent the single court.</p></div><label class="date-row">Date<input type="date" id="resDate" value="${d}" min="${todayStr()}"></label></div><div class="whole-card"><h3>Whole-day court rental</h3><p>${hourLabel(COURT_OPEN)} – ${hourLabel(COURT_CLOSE)} · Single court</p><strong>${peso(800)}</strong></div></section>
    <aside class="panel booking-summary"><h2>Booking summary</h2><div class="summary-line"><small>COURT</small><strong>Pickleball Court 1</strong></div><div class="summary-line"><small>DATE</small><strong>${fmtDate(d)}</strong></div><div class="summary-line"><small>TIME</small><strong>${hourLabel(COURT_OPEN)} - ${hourLabel(COURT_CLOSE)}</strong></div><div class="summary-line"><small>PLAYER</small><strong>${esc(me.name)}</strong></div><div class="summary-line"><small>PRICE</small><strong>${peso(800)}</strong></div><button class="btn btn-primary btn-block" data-action="confirmBooking" ${wholeBlocked ? 'disabled' : ''}>Rent whole day</button><button class="btn btn-ghost btn-block" data-action="go" data-page="openplay">Join OpenPlay</button></aside></div>
    <div class="panel"><h2>My upcoming reservations</h2>${mine.length ? bookingTable(mine, true) : '<p class="empty">No upcoming reservations.</p>'}</div>`;
};

function openPlayMatchResult(session, match, index) {
  const results = session.results || [];
  return results.find(result => Number(result.slot) === Number(match.slot))
    || (results.some(result => result.slot !== undefined) ? null : results[index] || null);
}
function openPlayBracket(session) {
  if (session.players.length < OPENPLAY_MIN_PLAYERS) {
    return `<p class="empty">At least ${OPENPLAY_MIN_PLAYERS} players are needed to schedule doubles matches.</p>`;
  }
  if (!session.schedule.length) {
    return `<p class="empty">${hasOpenPlayStarted(session.date, Number(session.startHour)) ? 'No match slots remain in this session.' : 'The match schedule appears when this session starts.'}</p>`;
  }
  return `<div class="bracket">${session.schedule.map((match, index) => {
    const result = openPlayMatchResult(session, match, index);
    return `<div class="bracket-match">
      <div class="bracket-match-head"><strong>Match ${match.slot}</strong><small>${Math.floor(match.minute / 60)}h ${String(match.minute % 60).padStart(2, '0')}m</small></div>
      ${match.teams.map(team => {
        const winner = result && team.some(id => result.winners.includes(id));
        const displayedTeam = team.length ? team : ['waiting'];
        return `<div class="bracket-team ${winner ? 'winner' : ''}"><span class="bracket-roster">${displayedTeam.map(id => id === 'waiting'
          ? '<span class="bracket-player"><span class="avatar small">?</span><span>Waiting for player</span></span>'
          : `<span class="bracket-player">${openPlayAvatar(id)}<span>${esc(userName(id))}</span></span>`).join('')}</span>${winner ? '<b>Winner</b>' : ''}</div>`;
      }).join('<div class="bracket-vs">vs</div>')}
    </div>`;
  }).join('')}</div>`;
}
function openPlayJoinList() {
  const date = state.openplayDate < todayStr()
    ? todayStr()
    : state.openplayDate > demoDate(1) ? demoDate(1) : state.openplayDate || todayStr();
  state.openplayDate = date;
  const sessions = db.openplays
    .filter(s => s.date === date && s.status !== 'Completed'
      && (OPENPLAY_START_HOURS.includes(Number(s.startHour))
        || s.players.includes(me.id)))
    .sort((a, b) => Number(a.startHour) - Number(b.startHour));
  sessions.forEach(session => {
    const unavailable = isPastOpenPlaySlot(session.date, Number(session.startHour))
      || openPlaySessionHasCourtConflict(session);
    if (unavailable) session.status = 'Unavailable';
    else if (session.status === 'Unavailable') session.status = 'Open';
  });
  return `<div class="panel"><div class="panel-head"><div><h2>Join OpenPlay</h2><p class="hint">Sessions run 6–10 AM, 1–5 PM, and 6–10 PM. Each 4-hour session costs ${peso(100)} per player; join during the first two hours.</p></div><label class="date-row">Date<input type="date" id="openPlayDate" value="${date}" min="${todayStr()}" max="${demoDate(1)}"></label></div>
    ${sessions.length ? sessions.map(session => {
      const joined = session.players.includes(me.id);
      const full = session.players.length >= OPENPLAY_CAPACITY;
      const unavailable = session.status === 'Unavailable';
      const joinable = canJoinOpenPlay(session);
      return `<div class="session-choice"><span><strong>${hourLabel(Number(session.startHour))} – ${hourLabel(Number(session.startHour) + OPENPLAY_DURATION_HOURS)}</strong><small>${session.players.length}/${OPENPLAY_CAPACITY} joined · ${peso(100)} entry fee</small></span>
      ${unavailable
        ? '<button class="btn btn-ghost btn-sm" disabled>Unavailable</button>'
        : joined
        ? hasOpenPlayStarted(session.date, Number(session.startHour))
          ? '<button class="btn btn-ghost btn-sm" disabled>Joined</button>'
          : `<button class="btn btn-danger btn-sm" data-action="leaveOpenPlay" data-id="${session.id}">Leave · ${peso(100)}</button>`
        : `<button class="btn btn-primary btn-sm" data-action="joinOpenPlay" data-id="${session.id}" ${full || !joinable ? 'disabled' : ''}>${full ? 'Session full' : joinable ? 'Join · ' + peso(100) : 'Join window closed'}</button>`}
      </div>`;
    }).join('') : '<p class="empty">No OpenPlay sessions are available on this date.</p>'}</div>`;
}
function selectedOpenPlaySession(sessions) {
  return sessions.find(session => session.id === state.openplaySessionId)
    || sessions.find(session => session.status !== 'Unavailable' && session.players.length === OPENPLAY_CAPACITY)
    || sessions.find(session => session.status !== 'Unavailable' && session.players.length > 0)
    || sessions[0];
}
function openPlayOwnerRoundControls(session) {
  if (session.status === 'Unavailable') return '<p class="badge Cancelled">Unavailable · timeslot has passed</p>';
  if (session.status === 'Completed') return `<p class="badge Completed">Results recorded</p>${openPlayBracket(session)}`;
  if (session.players.length < OPENPLAY_MIN_PLAYERS) return `<p class="empty">Waiting for at least ${OPENPLAY_MIN_PLAYERS} players to start doubles matches.</p>`;
  if (!hasOpenPlayStarted(session.date, Number(session.startHour))) {
    return `<p class="empty">Matches begin at ${hourLabel(Number(session.startHour))}. Players can join during the first two hours.</p>`;
  }
  if (!session.schedule.length) {
    const firstSlot = firstOpenPlayMatchSlot(session.date, Number(session.startHour));
    if (firstSlot > OPENPLAY_MATCH_COUNT) return '<p class="empty">No match slots remain in this session.</p>';
    session.schedule = buildOpenPlaySchedule(
      session.players,
      session,
      db.openplays,
      firstSlot
    );
  }
  const pendingMatch = session.schedule.find((match, index) => !openPlayMatchResult(session, match, index));
  const hasWinner = pendingMatch && session.roundWinners[String(pendingMatch.slot)] !== undefined;
  return `<div class="bracket">${session.schedule.map(match => {
    const choice = session.roundWinners[String(match.slot)];
    const result = openPlayMatchResult(session, match, session.schedule.indexOf(match));
    return `<div class="bracket-match"><div class="bracket-match-head"><strong>Match ${match.slot}</strong><small>${Math.floor(match.minute / 60)}h ${String(match.minute % 60).padStart(2, '0')}m</small></div>
      ${result ? '<p class="hint">Match completed</p>' : ''}
      ${match.teams.map((team, teamIndex) => `<button class="bracket-team ${choice === teamIndex ? 'winner' : ''}" data-action="markOpenPlayWinner" data-id="${session.id}" data-slot="${match.slot}" data-team="${teamIndex}" ${result || !pendingMatch || pendingMatch.slot !== match.slot ? 'disabled' : ''}><span class="bracket-roster">${team.map(id => `<span class="bracket-player"><span>${esc(userName(id))}</span></span>`).join('')}</span>${choice === teamIndex ? '<b>Winner</b>' : ''}</button>`).join('<div class="bracket-vs">vs</div>')}</div>`;
  }).join('')}</div><div class="actions"><button class="btn btn-primary" data-action="finishOpenPlayRound" data-id="${session.id}" ${hasWinner ? '' : 'disabled'}>Finish match</button><button class="btn btn-ghost" data-action="recordOpenPlayResult" data-id="${session.id}" ${pendingMatch ? 'disabled' : ''}>End and record session</button></div>`;
}
function openPlaySessionsForDisplay() {
  const today = todayStr();
  const recent = demoDate(-7);
  return db.openplays
    .filter(session =>
      (session.date >= today || (session.status === 'Completed' && session.date >= recent))
      && (session.status === 'Completed'
        || OPENPLAY_START_HOURS.includes(Number(session.startHour))
        || me.role === 'owner'
        || session.players.includes(me.id)))
    .sort((a, b) => a.date.localeCompare(b.date) || Number(a.startHour) - Number(b.startHour));
}
V.openplay = () => {
  const sessions = openPlaySessionsForDisplay();
  if (me.role === 'owner') {
    const selected = selectedOpenPlaySession(sessions);
    const sessionList = sessions;
    return `<div class="panel">    <div class="panel-head"><div><h2>OpenPlay match management</h2><p class="hint">Sessions run 6–10 AM, 1–5 PM, and 6–10 PM. Doubles matches run in 15-minute slots. Players can join through the first two hours; late arrivals are scheduled only for remaining matches.</p></div></div>${sessionList.length ? sessionList.map(session => {
      const active = selected && selected.id === session.id;
      return `<section class="panel"><div class="panel-head"><div><h3>${fmtDate(session.date)} · ${hourLabel(Number(session.startHour))} – ${hourLabel(Number(session.startHour) + OPENPLAY_DURATION_HOURS)}</h3><p class="hint">${session.players.length}/${OPENPLAY_CAPACITY} players · ${session.status}</p></div><button class="btn btn-ghost btn-sm" data-action="selectOpenPlay" data-id="${session.id}">${active ? 'Selected' : 'Manage'}</button></div>${active ? openPlayOwnerRoundControls(session) : ''}</section>`;
    }).join('') : '<p class="empty">No OpenPlay sessions available.</p>'}</div>`;
  }
  const selected = selectedOpenPlaySession(sessions);
  if (!selected) return openPlayJoinList();
  const joined = selected.players.includes(me.id);
  const full = selected.players.length >= OPENPLAY_CAPACITY;
  const canJoin = canJoinOpenPlay(selected);
  return `${openPlayJoinList()}<div class="panel"><div class="panel-head"><div><h2>OpenPlay · ${fmtDate(selected.date)}</h2>
    <p class="hint">Doubles · ${hourLabel(Number(selected.startHour))} – ${hourLabel(Number(selected.startHour) + OPENPLAY_DURATION_HOURS)} · 1 court · ${selected.players.length}/${OPENPLAY_CAPACITY} players · ${peso(100)} entry fee </p></div>
    ${selected.status === 'Completed' ? '<span class="badge Completed">Results recorded</span>' : selected.status === 'Unavailable' ? '<span class="badge Cancelled">Unavailable · timeslot has passed</span>' : joined ? '<div class="actions"><span class="badge Completed">Joined</span></div>' : `<button class="btn btn-ball" data-action="joinOpenPlay" data-id="${selected.id}" ${full || !canJoin ? 'disabled' : ''}>${full ? 'Session full' : canJoin ? 'Join · ' + peso(100) : 'Join window closed'}</button>`}</div>
    <div class="openplay-details">
      <section class="openplay-players"><h3>Players</h3><div class="player-list">${openPlayPlayers(selected).map(u => `<div class="player-cell">${userAvatar(u.id, 'small')}<span>${esc(u.name)}</span></div>`).join('') || '<p class="empty">No players yet.</p>'}</div></section>
      <section class="openplay-matches"><h3>Match schedule</h3><p class="hint">15-minute doubles matches · players joining late are scheduled for the remaining matches.</p>${openPlayBracket(selected)}</section>
    </div></div>`;
};

function bookingTable(list, withCancel, showPlayer) {
  return `<div class="table-wrap"><table>
    <thead><tr>${showPlayer ? '<th>Player</th>' : ''}<th>Date</th><th>Time</th><th>Type</th><th>Price</th><th>Status</th>${withCancel ? '<th></th>' : ''}</tr></thead>
    <tbody>${list.map(b => {
      const st = bStatus(b);
      return `<tr>${showPlayer ? `<td>${esc(userName(b.userId))}</td>` : ''}
        <td>${fmtDate(b.date)}</td><td>${hoursText(b)}</td><td>${b.type === 'whole' ? 'Whole day' : 'Hourly'}</td>
        <td>${peso(b.price)}</td><td>${badge(st)}</td>
        ${withCancel ? `<td>${st === 'Booked' ? `<button class="btn btn-danger btn-sm" data-action="cancelBooking" data-id="${b.id}">Cancel</button>` : ''}</td>` : ''}</tr>`;
    }).join('')}</tbody></table></div>`;
}

function cartLines() {
  return Object.entries(state.cart)
    .map(([id, qty]) => ({ item: db.items.find(i => i.id === id), qty }))
    .filter(l => l.item && l.qty > 0);
}
function itemCard(i) {
  const qty = state.cart[i.id] || 0;
  const out = i.stock <= 0;
  return `<div class="item ${out ? 'out' : ''}">
    <span class="emoji">${i.type === 'beverage' ? '🥤' : '🏓'}</span>
    <h3>${esc(i.name)}</h3>
    <span class="price">${peso(i.price)}${i.type === 'rental' ? ' per rental' : ''}</span>
    <span class="stock">${out ? 'Out of stock' : i.stock + ' available'}</span>
    <div class="qty">
      <button data-action="qty" data-id="${i.id}" data-delta="-1" ${qty ? '' : 'disabled'} aria-label="Remove one">−</button>
      <span>${qty}</span>
      <button data-action="qty" data-id="${i.id}" data-delta="1" ${qty >= i.stock ? 'disabled' : ''} aria-label="Add one">+</button>
    </div></div>`;
}
V.order = () => {
  const bev = db.items.filter(i => i.type === 'beverage');
  const rent = db.items.filter(i => i.type === 'rental');
  const lines = cartLines();
  const total = lines.reduce((a, l) => a + l.item.price * l.qty, 0);
  return `<div class="grid grid-2">
    <div>
      <div class="panel"><h2>Beverages</h2><p class="hint">Cold drinks, served at the counter.</p>
        <div class="items">${bev.map(itemCard).join('') || '<p class="empty">No beverages yet.</p>'}</div></div>
      <div class="panel"><h2>Equipment rental</h2><p class="hint">Paddles, balls and other gear. Return it at the counter after your game.</p>
        <div class="items">${rent.map(itemCard).join('') || '<p class="empty">No equipment yet.</p>'}</div></div>
    </div>
    <div>
      <div class="panel">
        <h2>Your order</h2>
        ${lines.length ? lines.map(l => `<div class="cart-line"><span>${l.qty} × ${esc(l.item.name)}</span><strong>${peso(l.item.price * l.qty)}</strong></div>`).join('')
          : '<p class="empty">Your order is empty. Add items with the + button.</p>'}
        <p style="margin:14px 0;font-family:var(--font-head);font-size:2rem">${peso(total)}</p>
        <div class="actions">
          <button class="btn btn-primary" data-action="placeOrder" ${lines.length ? '' : 'disabled'}>Place order</button>
          <button class="btn btn-ghost" data-action="clearCart" ${lines.length ? '' : 'disabled'}>Clear</button>
        </div>
      </div>
    </div></div>`;
};

function orderTable(list, withPlayer, role) {
  return `<div class="table-wrap"><table>
    <thead><tr>${withPlayer ? '<th>Player</th>' : ''}<th>Placed</th><th>Items</th><th>Total</th><th>Status</th><th></th></tr></thead>
    <tbody>${list.map(o => `<tr>${withPlayer ? `<td>${esc(userName(o.userId))}</td>` : ''}
      <td>${fmtStamp(o.created)}</td>
      <td>${o.items.map(i => i.qty + ' × ' + esc(i.name)).join(', ')}</td>
      <td>${peso(o.total)}</td><td>${badge(o.status)}</td>
      <td><div class="actions">
        ${role === 'owner' && o.status === 'Pending' ? `<button class="btn btn-primary btn-sm" data-action="completeOrder" data-id="${o.id}">Order Received</button>` : ''}
        ${role === 'user' && o.status === 'Pending' ? `<button class="btn btn-primary btn-sm" data-action="completeOwnOrder" data-id="${o.id}">Order Completed</button>` : ''}
        ${o.status === 'Pending' ? `<button class="btn btn-danger btn-sm" data-action="cancelOrder" data-id="${o.id}">Cancel</button>` : ''}
      </div></td></tr>`).join('')}</tbody></table></div>`;
}
V.records = () => {
  const s = userStats(me.id);
  const bk = db.bookings.filter(b => b.userId === me.id).sort((a, b) => bSort(b, a));
  const od = db.orders.filter(o => o.userId === me.id).sort((a, b) => b.created.localeCompare(a.created));
  return `
    <div class="grid grid-4" style="margin-bottom:22px">
      ${stat('Reservations', s.bookings, '📅')}${stat('Hours reserved', s.hours, '⏱️')}
      ${stat('Items ordered', s.bev + s.rent, '🛒')}${stat('Total spent', peso(s.spent), '💰')}
    </div>
    <div class="panel"><h2>Reservation history</h2>
      ${bk.length ? bookingTable(bk, true) : '<p class="empty">No reservations yet.</p>'}</div>
    <div class="panel"><h2>Order history</h2>
      ${od.length ? orderTable(od, false, 'user') : '<p class="empty">No orders yet.</p>'}</div>`;
};

V.contact = () => `
  <section class="panel contact-hero">
    <p class="eyebrow">We are here to help</p>
    <h2>Contact Us</h2>
    <p class="hint">Send an inquiry or suggestion directly to the owners. Your account details are included automatically.</p>
  </section>
  <form class="panel contact-form" data-form="inquiry">
    <label>What is this about?
      <select name="category" required>
        <option value="Inquiry">Inquiry</option>
        <option value="Suggestion">Suggestion</option>
      </select>
    </label>
    <label>Your message
      <textarea name="message" rows="5" minlength="5" maxlength="2000" placeholder="Write your question or suggestion here..." required></textarea>
    </label>
    <p id="inquiryError" class="form-error" role="alert"></p>
    <button class="btn btn-primary" type="submit">Send to owners</button>
  </form>`;

V.inquiries = () => {
  const inquiries = (db.inquiries || []).slice().sort((a, b) => b.created.localeCompare(a.created));
  return `<section class="panel">
    <div class="panel-head">
      <div><h2>Inquiries</h2><p class="hint">${inquiries.length} message${inquiries.length === 1 ? '' : 's'} from players</p></div>
      <button class="btn btn-ghost btn-sm" type="button" data-action="refreshInquiries">Refresh</button>
    </div>
    ${inquiries.length ? `<div class="inquiry-list">${inquiries.map(inquiry => `
      <article class="inquiry-card">
        <div class="inquiry-card-head"><strong>${esc(inquiry.category)}</strong><time>${esc(fmtStamp(inquiry.created))}</time></div>
        <p class="inquiry-message">${esc(inquiry.message)}</p>
        <p class="inquiry-sender"><strong>${esc(inquiry.name)}</strong> · @${esc(inquiry.username)} · ${esc(inquiry.contact)}</p>
      </article>`).join('')}</div>` : '<p class="empty">No inquiries yet. Player messages will appear here.</p>'}
  </section>`;
};

V.achievements = () => {
  const s = userStats(me.id);
  const done = BADGES.filter(b => b.val(s) >= b.goal).length;
  return `<div class="panel"><h2>Your achievements</h2>
      <p class="hint">${done} of ${BADGES.length} unlocked. They update as you reserve, order and rent.</p>
      <div class="badges">${BADGES.map(b => {
        const v = Math.min(b.val(s), b.goal), ok = v >= b.goal;
        return `<div class="achv ${ok ? '' : 'locked'}">
          <div class="medal">${b.icon}</div><h3>${b.name}</h3><p>${b.desc}</p>
          <div class="bar"><i style="width:${(v / b.goal) * 100}%"></i></div><small>${v} / ${b.goal}${ok ? ' · Unlocked' : ''}</small></div>`;
      }).join('')}</div></div>`;
};

V.profile = () => {
  const s = me.role === 'owner' ? null : userStats(me.id);
  const remindersEnabled = me.preferences?.bookingReminders !== false;
  const caption = typeof me.caption === 'string' ? me.caption.trim() : '';
  return `<div class="profile-layout"><section class="panel identity-card"><h2>User avatar card</h2>${userAvatar(me.id, 'profile-avatar')}
    <h1>${esc(me.name)}</h1><p class="hint">${me.role === 'owner' ? 'Owner' : 'Player'} · @${esc(me.username)}</p>
    <p class="profile-caption ${caption ? '' : 'profile-caption-empty'}">${caption ? esc(caption) : 'Add an optional short description in Profile Preferences.'}</p>
  </section><div class="profile-right"><section class="panel"><h2>Personal stats</h2>${s ? `<div class="profile-metric"><span>▦ Courts booked</span><strong>${s.bookings}</strong></div><div class="profile-metric"><span>◷ Game hours</span><strong>${s.hours}</strong></div><div class="profile-metric"><span>⌁ Games played</span><strong>${s.bookings}</strong></div>` : '<p class="empty">Owner profile</p>'}</section>
  <section class="panel preference-card"><h2>Preference settings</h2><button type="button" class="profile-metric reminder-setting" data-action="toggleBookingReminders" aria-pressed="${remindersEnabled}"><span>Booking reminders<small>Notify me 30 minutes before a booking</small></span><span class="toggle ${remindersEnabled ? 'on' : ''}" aria-hidden="true"></span></button></section>
  <section class="panel profile-form-card"><h2>Profile preferences</h2><form data-form="profile">
    <div class="profile-head">${userAvatar(me.id, 'small')}<div><p class="hint">${me.role === 'owner' ? 'Owner' : 'Player'} · joined ${fmtDate(me.joined.slice(0, 10))}</p></div></div>
      <label>Profile picture<input id="avatarInput" type="file" accept="image/png,image/jpeg,image/webp"><small class="hint">Choose a JPG, PNG, or WebP image.</small></label>
      <div class="form-grid">
        <label>Full name<input name="name" value="${esc(me.name)}" required></label>
        <label>Contact number<input name="contact" type="tel" value="${esc(me.contact)}" minlength="11" maxlength="11" pattern="09[0-9]{9}" inputmode="numeric" required></label>
        <label>Username<input value="${esc(me.username)}" disabled></label>
        <label>New password (leave empty to keep)<input name="password" type="password" minlength="8" pattern="(?=.*[A-Z])(?=.*[0-9])(?=.*[^A-Za-z0-9]).{8,}" title="At least 8 characters, including 1 uppercase letter, 1 number, and 1 special character"></label>
      </div>
      <label>Brief description (optional)<textarea name="caption" rows="4" maxlength="280" placeholder="A little about you...">${esc(me.caption || '')}</textarea><small class="hint">Up to 280 characters. Leave blank if you prefer.</small></label>
      <p class="form-error" id="profileError"></p>
      <button class="btn btn-primary" type="submit">Save changes</button>
    </form></section></div></div>
    ${s ? `<div class="panel profile-rewards"><h2>Recent activity / rewards</h2><div class="reward-grid"><span>Last game <strong>${s.bookings ? 'Recently' : '—'}</strong></span><span>Rewards points <strong>${s.bookings * 50}</strong></span><span>Next perk <strong>500 milestones</strong></span><span>Reward <strong>Free court hour</strong></span></div><h3>Achievements</h3><div class="badges">${BADGES.map(b => {
      const v = Math.min(b.val(s), b.goal), ok = v >= b.goal;
      return `<div class="achv ${ok ? '' : 'locked'}"><div class="medal">${b.icon}</div><h3>${b.name}</h3><p>${b.desc}</p><div class="bar"><i style="width:${(v / b.goal) * 100}%"></i></div><small>${v} / ${b.goal}${ok ? ' · Unlocked' : ''}</small></div>`;
    }).join('')}</div></div>` : ''}`;
};

function usersRows() {
  const q = state.userFilter.trim().toLowerCase();
  const list = db.users.filter(u => u.role === 'user' && (!q || (u.name + ' ' + u.username + ' ' + u.contact).toLowerCase().includes(q)));
  if (!list.length) return '<tr><td colspan="8" class="empty">No players found.</td></tr>';
  return list.map(u => {
    const s = userStats(u.id);
    return `<tr><td><strong>${esc(u.name)}</strong></td><td>@${esc(u.username)}</td><td>${esc(u.contact)}</td>
      <td>${fmtDate(u.joined.slice(0, 10))}</td><td>${s.bookings}</td><td>${s.orders}</td><td>${peso(s.spent)}</td>
      <td><div class="actions">
        <button class="btn btn-ghost btn-sm" data-action="viewUser" data-id="${u.id}">View</button>
        <button class="btn btn-danger btn-sm" data-action="deleteUser" data-id="${u.id}">Delete</button>
      </div></td></tr>`;
  }).join('');
}
V.users = () => `<div class="panel">
  <div class="panel-head">
    <div><h2>Registered players</h2><p class="hint">Only the owner can see this information.</p></div>
    <input id="userFilter" placeholder="Filter by name, username or contact" value="${esc(state.userFilter)}" style="min-width:260px;margin:0">
  </div>
  <div class="table-wrap"><table>
    <thead><tr><th>Name</th><th>Username</th><th>Contact</th><th>Joined</th><th>Reservations</th><th>Orders</th><th>Spent</th><th></th></tr></thead>
    <tbody id="usersBody">${usersRows()}</tbody></table></div></div>`;

V.reservations = () => {
  let list = db.bookings.slice().sort((a, b) => bSort(b, a));
  if (state.resFilter) list = list.filter(b => b.date === state.resFilter);
  return `<div class="panel">
    <div class="panel-head">
      <div><h2>All reservations</h2><p class="hint">One court. Newest dates first.</p></div>
      <div class="actions" style="align-items:flex-end">
        <label style="margin:0">Filter by date<input type="date" id="resFilter" value="${state.resFilter}" style="margin-top:5px"></label>
        <button class="btn btn-ghost" data-action="clearResFilter">Show all</button>
      </div>
    </div>
    ${list.length ? bookingTable(list, true, true) : '<p class="empty">No reservations found.</p>'}</div>`;
};

V.orders = () => {
  const list = db.orders.slice().sort((a, b) => b.created.localeCompare(a.created));
  return `<div class="panel"><h2>All orders</h2>
    <p class="hint">Marking an order as done returns any rented equipment to stock.</p>
    ${list.length ? orderTable(list, true, 'owner') : '<p class="empty">No orders yet.</p>'}</div>`;
};

V.inventory = () => {
  const { hourRate } = db.settings;
  return `<div class="panel"><h2>Court rates</h2><p class="hint">New rates apply to new reservations only.</p>
      <form data-form="rates"><div class="form-grid">
        <label>Price per hour (₱)<input name="hourRate" type="number" min="0" value="${hourRate}" required></label>
        <label>Whole-day price (₱)<input type="number" value="800" readonly></label>
      </div><button class="btn btn-primary" type="submit">Save rates</button></form></div>
    <div class="panel">
      <div class="panel-head"><div><h2>Items</h2><p class="hint">Beverages are sold. Rentals are returned to stock when the order is done.</p></div>
        <button class="btn btn-ball" data-action="newItem">Add item</button></div>
      <div class="table-wrap"><table>
        <thead><tr><th>Item</th><th>Type</th><th>Price</th><th>Stock</th><th></th></tr></thead>
        <tbody>${db.items.map(i => `<tr><td>${esc(i.name)}</td><td>${i.type === 'beverage' ? 'Beverage (sold)' : 'Equipment (rented)'}</td>
          <td>${peso(i.price)}</td><td>${i.stock}</td>
          <td><div class="actions"><button class="btn btn-ghost btn-sm" data-action="editItem" data-id="${i.id}">Edit</button>
          <button class="btn btn-danger btn-sm" data-action="deleteItem" data-id="${i.id}">Delete</button></div></td></tr>`).join('')}</tbody>
      </table></div></div>`;
};

function render() {
  const list = MENUS[me.role];
  if (!list.some(m => m.id === page)) page = 'dashboard';
  const cur = list.find(m => m.id === page);
  $('#menu').innerHTML = list.map(m =>
    `<button class="menu-item ${m.id === page ? 'active' : ''}" data-action="go" data-page="${m.id}"><span class="menu-icon">${m.icon}</span><span>${m.label}</span></button>`).join('');
  $('#pageTitle').textContent = cur.label;
  $('#userChip').innerHTML = `${userAvatar(me.id)}<div>${esc(me.name)}<small>${me.role === 'owner' ? 'Owner' : 'Player'}</small></div>`;
  $('#view').innerHTML = V[page]();
}
async function refreshOwnerInquiries(notify = false) {
  if (!me || me.role !== 'owner') return;
  if (!mysqlAvailable) {
    if (notify) toast('Inquiries cannot be refreshed while MySQL is unavailable.', 'error');
    return;
  }
  try {
    const response = await fetch('/api/state');
    if (!response.ok) throw new Error('MySQL returned HTTP ' + response.status);
    const result = await response.json();
    if (!result.database || !result.state) throw new Error('MySQL is unavailable.');
    const latest = Array.isArray(result.state.inquiries) ? result.state.inquiries : [];
    if (JSON.stringify(latest) !== JSON.stringify(db.inquiries || [])) {
      db.inquiries = latest;
      if (page === 'inquiries') render();
    }
  } catch (error) {
    console.error('Could not refresh owner inquiries:', error);
    if (notify) toast('Could not refresh inquiries from MySQL.', 'error');
  }
}
function go(id) {
  page = id;
  closeSidebar();
  hideSearch();
  render();
  if (page === 'inquiries') refreshOwnerInquiries(true);
  window.scrollTo(0, 0);
}
function showLoading() {
  const overlay = document.createElement('div');
  overlay.id = 'loadingOverlay';
  overlay.className = 'onload';
  overlay.setAttribute('aria-hidden', 'true');
  overlay.innerHTML = `
    <div class="loader-content">
      <div class="loader-ball"></div>
      <div class="loader-text">Loading dnkq...</div>
    </div>
  `;
  document.body.appendChild(overlay);
  overlay.offsetHeight;
  return overlay;
}

function hideLoading() {
  const overlay = $('#loadingOverlay');
  if (overlay) {
    overlay.classList.add('hidden');
    setTimeout(() => overlay.remove(), 500);
  }
}

function showApp() {
  $('#auth').classList.add('hidden');
  $('#app').classList.remove('hidden');
  page = 'dashboard';
  applyTheme(localStorage.getItem('dnkq_theme') || 'dark');
  render();
}
function showAuth() {
  $('#app').classList.add('hidden');
  $('#auth').classList.remove('hidden');
  applyTheme('dark');
}
function openSidebar() { $('#sidebar').classList.add('open'); $('#overlay').classList.add('show'); }
function closeSidebar() { $('#sidebar').classList.remove('open'); $('#overlay').classList.remove('show'); }

function applyTheme(theme) {
  const next = theme === 'light' ? 'light' : 'dark';
  if (next === 'dark') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = next;

  document.querySelectorAll('[data-action="toggleTheme"]').forEach(button => {
    const isLight = next === 'light';
    button.setAttribute('aria-label', isLight ? 'Switch to dark mode' : 'Switch to light mode');
    button.title = isLight ? 'Switch to dark mode' : 'Switch to light mode';
    const icon = button.querySelector('.theme-icon');
    if (icon) icon.textContent = isLight ? '🌙' : '☀️';
  });
}

function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  localStorage.setItem('dnkq_theme', next);
  applyTheme(next);
}

function toast(msg, type = '') {
  const t = document.createElement('div');
  t.className = 'toast ' + type + (String(msg).startsWith('dnkq!') ? ' dnkq' : '');
  t.textContent = msg;
  $('#toastRoot').appendChild(t);
  setTimeout(() => t.remove(), 3200);
}
function openModal(html) {
  $('#modalRoot').innerHTML = `<div class="modal-back" data-action="modalBg"><div class="modal">${html}</div></div>`;
}
function closeModal() { $('#modalRoot').innerHTML = ''; }

let searchHits = [];
function runSearch(q) {
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const box = $('#searchResults');
  if (!words.length) { hideSearch(); return; }
  searchHits = [];
  MENUS[me.role].forEach(m => {
    const hay = (m.label + ' ' + m.keys).toLowerCase();
    if (words.every(w => hay.includes(w))) searchHits.push({ kind: 'page', id: m.id, label: m.label, icon: m.icon, note: 'Page' });
  });
  if (me.role === 'owner') {
    db.users.filter(u => u.role === 'user' && words.every(w => (u.name + ' ' + u.username).toLowerCase().includes(w)))
      .slice(0, 4).forEach(u => searchHits.push({ kind: 'user', id: u.id, label: u.name, icon: '👤', note: 'Player' }));
  }
  db.openplays.filter(s => words.every(w => (`openplay doubles ${s.date} ${s.players.map(userName).join(' ')}`).toLowerCase().includes(w)))
    .slice(0, 4).forEach(s => searchHits.push({ kind: 'openplay', id: s.id, label: `OpenPlay · ${s.date}`, icon: '🏓', note: 'Session' }));
  db.orders.filter(o => words.every(w => (`order ${o.status} ${o.items.map(i => i.name).join(' ')}`).toLowerCase().includes(w)))
    .slice(0, 4).forEach(o => searchHits.push({ kind: 'order', id: o.id, label: `Order · ${o.status}`, icon: '🧾', note: 'Record' }));
  box.innerHTML = searchHits.length
    ? searchHits.map((h, i) => `<button class="search-item" data-action="searchGo" data-idx="${i}"><span>${h.icon}</span><span>${esc(h.label)}</span><small>${h.note}</small></button>`).join('')
    : '<p class="search-empty">Nothing found. Try “reserve”, “orders” or “profile”.</p>';
  box.classList.remove('hidden');
}
function hideSearch() { $('#searchResults').classList.add('hidden'); }
function openHit(h) {
  $('#search').value = '';
  if (h.kind === 'user') { state.userFilter = db.users.find(u => u.id === h.id).username; go('users'); }
  else if (h.kind === 'openplay') { state.openplaySessionId = h.id; go('openplay'); }
  else if (h.kind === 'order') go('records');
  else go(h.id);
}

function joinOpenPlay(id) {
  const session = db.openplays.find(s => s.id === id);
  if (!session || !canJoinOpenPlay(session) || session.players.includes(me.id)) {
    if (session) toast('This OpenPlay timeslot is unavailable.', 'error');
    return;
  }
  if (session.players.length >= OPENPLAY_CAPACITY) { toast('This OpenPlay session is full.', 'error'); return; }
  const loading = showLoading();
  setTimeout(() => {
    session.players.push(me.id);
    session.paidPlayers = session.paidPlayers || [];
    if (!session.paidPlayers.includes(me.id)) session.paidPlayers.push(me.id);
    session.price = 100;
    rebuildOpenPlaySchedule(session);
    saveDB(); hideLoading(); toast('dnkq! OpenPlay joined for ₱100.'); render();
  }, 600);
}
function leaveOpenPlay(id) {
  const session = db.openplays.find(s => s.id === id);
  if (!session || !session.players.includes(me.id)) return;
  if ((session.results || []).length || hasOpenPlayStarted(session.date, Number(session.startHour))) {
    toast('Players cannot leave after the session matches have started.', 'error');
    return;
  }
  if (!confirm('Leave this OpenPlay timeslot?')) return;
  const loading = showLoading();
  setTimeout(() => {
    session.players = session.players.filter(playerId => playerId !== me.id);
    session.paidPlayers = (session.paidPlayers || []).filter(playerId => playerId !== me.id);
    session.results = session.results.filter(result => !result.players.includes(me.id));
    Object.keys(session.roundWinners || {}).forEach(slot => delete session.roundWinners[slot]);
    rebuildOpenPlaySchedule(session);
    saveDB(); hideLoading(); toast('You left the OpenPlay timeslot. Choose another time.'); render();
  }, 600);
}
function finishOpenPlayRound(id) {
  const session = db.openplays.find(s => s.id === id);
  if (!session || session.status === 'Completed' || !session.schedule.length) return;
  const matchIndex = session.schedule.findIndex((entry, index) => !openPlayMatchResult(session, entry, index));
  if (matchIndex < 0) return;
  const match = session.schedule[matchIndex];
  const teamIndex = session.roundWinners[String(match.slot)];
  if (teamIndex === undefined) { toast('Mark the winning team before finishing the match.', 'error'); return; }
  const loading = showLoading();
  setTimeout(() => {
    session.results = session.results || [];
    session.results.push({ slot: match.slot, players: match.players, teams: match.teams, winners: match.teams[teamIndex] });
    delete session.roundWinners[String(match.slot)];
    saveDB(); hideLoading(); toast('Match ' + match.slot + ' finished.'); render();
  }, 600);
}
function recordOpenPlayResult(id) {
  const session = db.openplays.find(s => s.id === id);
  if (!session || session.status === 'Completed'
      || !session.schedule.length
      || session.schedule.some((match, index) => !openPlayMatchResult(session, match, index))) return;
  const loading = showLoading();
  setTimeout(() => {
    session.status = 'Completed';
    session.recorded = true;
    saveDB(); hideLoading(); toast('dnkq! OpenPlay session recorded to player achievements.'); render();
  }, 600);
}
function confirmBooking() {
  const date = state.resDate;
  const taken = takenHours(date);
  const now = philippineTimeNow();
  if (taken.size || date < now.date || (date === now.date && now.hour >= COURT_OPEN)) { toast('The whole day is not available on this date.', 'error'); return; }
  const hours = [];
  for (let h = COURT_OPEN; h < COURT_CLOSE; h++) hours.push(h);
  const type = 'whole';
  const price = 800;
  const loading = showLoading();
  setTimeout(() => {
    db.bookings.push({ id: uid('b'), userId: me.id, date, type, hours, price, status: 'Booked', created: new Date().toISOString() });
    saveDB();
    state.selHours = [];
    hideLoading(); toast('dnkq! Court reserved for ' + fmtDate(date) + '.'); render();
  }, 600);
}

function cancelBooking(id) {
  const b = db.bookings.find(x => x.id === id);
  if (!b || (me.role !== 'owner' && b.userId !== me.id) || bStatus(b) !== 'Booked') return;
  if (!confirm('Cancel this reservation?')) return;
  const loading = showLoading();
  setTimeout(() => {
    b.status = 'Cancelled';
    saveDB(); hideLoading(); toast('Reservation cancelled.'); render();
  }, 600);
}

function placeOrder() {
  const lines = cartLines();
  if (!lines.length) return;
  if (lines.some(l => l.qty > l.item.stock)) { toast('Not enough stock for one of the items.', 'error'); return; }
  const loading = showLoading();
  setTimeout(() => {
    const items = lines.map(l => ({ id: l.item.id, name: l.item.name, type: l.item.type, price: l.item.price, qty: l.qty }));
    lines.forEach(l => { l.item.stock -= l.qty; });
    db.orders.push({ id: uid('o'), userId: me.id, items, total: items.reduce((a, i) => a + i.price * i.qty, 0), status: 'Pending', created: new Date().toISOString() });
    saveDB();
    state.cart = {};
    hideLoading(); toast('dnkq! Order placed. Pick it up at the counter.'); render();
  }, 600);
}

function cancelOrder(id) {
  const o = db.orders.find(x => x.id === id);
  if (!o || o.status !== 'Pending' || (me.role !== 'owner' && o.userId !== me.id)) return;
  if (!confirm('Cancel this order?')) return;
  const loading = showLoading();
  setTimeout(() => {
    restoreStock(o, false);
    o.status = 'Cancelled';
    saveDB(); hideLoading(); toast('Order cancelled.'); render();
  }, 600);
}
function completeOrder(id) {
  const o = db.orders.find(x => x.id === id);
  if (!o || me.role !== 'owner' || o.status !== 'Pending') return;
  const loading = showLoading();
  setTimeout(() => {
    restoreStock(o, true); // rented items come back to stock
    o.status = 'Received / Completed';
    saveDB(); hideLoading(); toast('dnkq! Order received and completed.'); render();
  }, 600);
}
function completeOwnOrder(id) {
  const o = db.orders.find(x => x.id === id);
  if (!o || me.role !== 'user' || o.userId !== me.id || o.status !== 'Pending') return;
  if (!confirm('Mark this order as completed?')) return;
  const loading = showLoading();
  setTimeout(() => {
    restoreStock(o, true);
    o.status = 'Received / Completed';
    saveDB(); hideLoading(); toast('dnkq! Order completed.'); render();
  }, 600);
}

function viewUser(id) {
  const u = db.users.find(x => x.id === id);
  if (!u) return;
  const s = userStats(u.id);
  const bk = db.bookings.filter(b => b.userId === u.id).sort((a, b) => bSort(b, a));
  const od = db.orders.filter(o => o.userId === u.id).sort((a, b) => b.created.localeCompare(a.created));
  openModal(`<h2>${esc(u.name)}</h2>
    <p class="hint">@${esc(u.username)} · ${esc(u.contact)} · joined ${fmtDate(u.joined.slice(0, 10))}</p>
    <div class="grid grid-4" style="margin-bottom:14px">${stat('Reservations', s.bookings, '📅')}${stat('Hours', s.hours, '⏱️')}${stat('Orders', s.orders, '🛒')}${stat('Spent', peso(s.spent), '💰')}</div>
    <h3 style="margin:10px 0 6px">Reservations</h3>${bk.length ? bookingTable(bk, false) : '<p class="empty">None</p>'}
    <h3 style="margin:10px 0 6px">Orders</h3>${od.length ? orderTable(od, false, 'view') .replace(/<th><\/th>/, '').replace(/<td><div class="actions">[\s\S]*?<\/div><\/td>/g, '') : '<p class="empty">None</p>'}
    <div class="modal-actions"><button class="btn btn-primary" data-action="closeModal">Close</button></div>`);
}
function deleteUser(id) {
  const u = db.users.find(x => x.id === id);
  if (!u || u.role === 'owner') return;
  if (!confirm('Delete ' + u.name + ' and all of their reservations and orders?')) return;
  db.orders.filter(o => o.userId === id && o.status === 'Pending').forEach(o => restoreStock(o, false));
  db.bookings = db.bookings.filter(b => b.userId !== id);
  db.orders = db.orders.filter(o => o.userId !== id);
  db.users = db.users.filter(x => x.id !== id);
  saveDB(); toast('Player deleted.'); render();
}

async function toggleBookingReminders() {
  const user = me;
  const enabled = user.preferences?.bookingReminders !== false;
  if (enabled) {
    user.preferences = { ...user.preferences, bookingReminders: false };
    saveDB();
    render();
    return;
  }

  if ('Notification' in window && Notification.permission === 'default') {
    try {
      await Notification.requestPermission();
    } catch (error) {
      console.error('Could not request notification permission:', error);
      toast('Browser permission could not be requested. In-app reminders will still work.', 'error');
    }
  }
  if (me !== user) return;
  user.preferences = { ...user.preferences, bookingReminders: true };
  saveDB();
  render();
  checkBookingReminders();
}

function checkBookingReminders() {
  if (!me || me.preferences?.bookingReminders === false) return;
  const storageKey = 'dnkq_booking_reminders_sent_' + me.id;
  let sent = bookingReminderCache.get(me.id);
  if (!sent) {
    try {
      const sentIds = JSON.parse(localStorage.getItem(storageKey) || '[]');
      sent = new Set(Array.isArray(sentIds) ? sentIds : []);
    } catch (error) {
      console.error('Could not read sent booking reminders:', error);
      toast('Could not load reminder history; a reminder may repeat.', 'error');
      sent = new Set();
    }
    bookingReminderCache.set(me.id, sent);
  }

  const now = Date.now();
  let changed = false;
  db.bookings.filter(booking => booking.userId === me.id && booking.status !== 'Cancelled').forEach(booking => {
    if (!Array.isArray(booking.hours) || !booking.hours.length || sent.has(booking.id)) return;
    const start = new Date(`${booking.date}T${pad(Math.min(...booking.hours))}:00:00+08:00`).getTime();
    if (!Number.isFinite(start) || now < start - BOOKING_REMINDER_LEAD_MS || now >= start) return;

    sent.add(booking.id);
    changed = true;
    const message = `Your court booking starts at ${hourLabel(Math.min(...booking.hours))} on ${fmtDate(booking.date)}.`;
    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        new Notification('Booking reminder', { body: message, tag: 'booking-reminder-' + booking.id });
      } catch (error) {
        console.error('Could not show browser booking reminder:', error);
        toast(message);
      }
    } else {
      toast('Booking reminder: ' + message);
    }
  });

  if (changed) {
    try {
      localStorage.setItem(storageKey, JSON.stringify([...sent]));
    } catch (error) {
      console.error('Could not save sent booking reminders:', error);
      toast('Could not save reminder history; a reminder may repeat.', 'error');
    }
  }
}

function itemModal(item) {
  const i = item || { id: '', name: '', type: 'beverage', price: 0, stock: 0 };
  openModal(`<h2>${item ? 'Edit item' : 'Add item'}</h2>
    <form data-form="item">
      <input type="hidden" name="id" value="${i.id}">
      <label>Name<input name="name" value="${esc(i.name)}" required></label>
      <label>Type<select name="type">
        <option value="beverage" ${i.type === 'beverage' ? 'selected' : ''}>Beverage (sold)</option>
        <option value="rental" ${i.type === 'rental' ? 'selected' : ''}>Equipment (rented)</option></select></label>
      <div class="form-grid">
        <label>Price (₱)<input name="price" type="number" min="0" value="${i.price}" required></label>
        <label>Stock<input name="stock" type="number" min="0" value="${i.stock}" required></label>
      </div>
      <div class="modal-actions">
        <button type="button" class="btn btn-ghost" data-action="closeModal">Cancel</button>
        <button type="submit" class="btn btn-primary">Save item</button>
      </div></form>`);
}

function handleAction(el, e) {
  const d = el.dataset;
  switch (d.action) {
    case 'toggleTheme': toggleTheme(); break;
    case 'toggleBookingReminders': toggleBookingReminders(); break;
    case 'togglePassword': {
      const wrap = el.closest('.password-wrap');
      const input = wrap.querySelector('input');
      if (input.type === 'password') {
        input.type = 'text';
        el.textContent = '🙈';
        el.setAttribute('aria-label', 'Hide password');
        el.title = 'Hide password';
      } else {
        input.type = 'password';
        el.textContent = '👁';
        el.setAttribute('aria-label', 'Show password');
        el.title = 'Show password';
      }
      break;
    }
    case 'setRevenueGrouping':
      state.revenueGrouping = d.grouping === 'weekly' ? 'weekly' : 'daily';
      render();
      break;
    case 'authTab':
      document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t === el));
      $('#loginForm').classList.toggle('hidden', d.tab !== 'login');
      $('#registerForm').classList.toggle('hidden', d.tab !== 'register');
      break;
    case 'logout': {
      const loading = showLoading();
      setTimeout(() => {
        localStorage.removeItem(SESSION_KEY);
        me = null;
        state.cart = {};
        state.selHours = [];
        closeSidebar();
        hideLoading();
        showAuth();
      }, 600);
      break;
    }
    case 'openSidebar': openSidebar(); break;
    case 'closeSidebar': closeSidebar(); break;
    case 'go': go(d.page); break;
    case 'refreshInquiries': refreshOwnerInquiries(true); break;
    case 'searchGo': openHit(searchHits[Number(d.idx)]); break;
    case 'setMode': state.resMode = d.mode; state.selHours = []; render(); break;
    case 'toggleSlot': {
      const h = Number(d.hour);
      state.selHours = state.selHours.includes(h) ? state.selHours.filter(x => x !== h) : [...state.selHours, h].sort((a, b) => a - b);
      render(); break;
    }
    case 'confirmBooking': confirmBooking(); break;
    case 'cancelBooking': cancelBooking(d.id); break;
    case 'qty': {
      const item = db.items.find(i => i.id === d.id);
      const next = (state.cart[d.id] || 0) + Number(d.delta);
      if (item && next >= 0 && next <= item.stock) state.cart[d.id] = next;
      render(); break;
    }
    case 'clearCart': state.cart = {}; render(); break;
    case 'placeOrder': placeOrder(); break;
    case 'cancelOrder': cancelOrder(d.id); break;
    case 'completeOrder': completeOrder(d.id); break;
    case 'completeOwnOrder': completeOwnOrder(d.id); break;
    case 'joinOpenPlay': joinOpenPlay(d.id); break;
    case 'leaveOpenPlay': leaveOpenPlay(d.id); break;
    case 'selectOpenPlay': state.openplaySessionId = d.id; go('openplay'); break;
    case 'markOpenPlayWinner': {
      const session = db.openplays.find(s => s.id === d.id);
      if (session && me.role === 'owner' && session.status !== 'Completed') {
        session.roundWinners = session.roundWinners || {};
        session.roundWinners[d.slot] = Number(d.team);
        saveDB(); render();
      }
      break;
    }
    case 'finishOpenPlayRound': finishOpenPlayRound(d.id); break;
    case 'recordOpenPlayResult': recordOpenPlayResult(d.id); break;
    case 'viewUser': viewUser(d.id); break;
    case 'deleteUser': deleteUser(d.id); break;
    case 'clearResFilter': state.resFilter = ''; render(); break;
    case 'newItem': itemModal(null); break;
    case 'editItem': itemModal(db.items.find(i => i.id === d.id)); break;
    case 'deleteItem':
      if (confirm('Delete this item?')) { db.items = db.items.filter(i => i.id !== d.id); saveDB(); toast('Item deleted.'); render(); }
      break;
    case 'closeModal': closeModal(); break;
    case 'modalBg': if (e.target === el) closeModal(); break;
  }
}

function validateRegistrationField(input) {
  if (!input || !input.closest('#registerForm')) return;

  const err = $('#registerError');
  const value = input.value;

  if (input.name === 'contact') {
    if (!/^09[0-9]{9}$/.test(value)) {
      err.textContent = 'Phone format: exactly 11 digits starting with 09. Example: 09123456789';
      return;
    }
    if (db.users.some(user => user.contact === value.trim())) {
      err.textContent = 'Phone number already exists';
      return;
    }
    err.textContent = '';
  }

  if (input.name === 'username') {
    const username = value.trim();
    if (!username) {
      err.textContent = 'Username example: carel123 (3–20 letters, numbers, dot or underscore).';
      return;
    }
    if (!/^[A-Za-z0-9_.]{3,20}$/.test(username)) {
      err.textContent = 'Username example: carel123 (3–20 letters, numbers, dot or underscore).';
      return;
    }
    if (db.users.some(user => user.username.toLowerCase() === username.toLowerCase())) {
      err.textContent = 'Username already exists';
      return;
    }
    err.textContent = '';
  }

  if (input.name === 'password') {
    const validLength = value.length >= 8;
    const validUppercase = /[A-Z]/.test(value);
    const validNumber = /[0-9]/.test(value);
    const validSpecial = /[^A-Za-z0-9]/.test(value);
    err.textContent = validLength && validUppercase && validNumber && validSpecial
      ? ''
      : 'Password format: 8+ characters with 1 uppercase, 1 number, and 1 special character. Example: MyPass1!';
  }
}

async function handleForm(form) {
  const f = Object.fromEntries(new FormData(form).entries());
  switch (form.dataset.form) {
    case 'login': {
      const u = db.users.find(x => x.username.toLowerCase() === f.username.trim().toLowerCase() && x.password === f.password);
      if (!u) { $('#loginError').textContent = 'Wrong username or password.'; return; }
      $('#loginError').textContent = '';
      const loading = showLoading();
      setTimeout(() => {
        me = u; localStorage.setItem(SESSION_KEY, u.id); form.reset(); hideLoading(); showApp();
      }, 800);
      break;
    }
    case 'register': {
      const err = $('#registerError');
      const username = f.username.trim();
      if (!/^[A-Za-z0-9_.]{3,20}$/.test(username)) { err.textContent = 'Username: 3–20 letters, numbers, dot or underscore.'; return; }
      if (db.users.some(x => x.username.toLowerCase() === username.toLowerCase())) {
        err.textContent = 'Username already exists';
        return;
      }
      if (!/^09[0-9]{9}$/.test(f.contact.trim())) { err.textContent = 'Contact number must be exactly 11 digits and start with 09.'; return; }
      if (db.users.some(user => user.contact === f.contact.trim())) { err.textContent = 'Phone number already exists'; return; }
      if (f.password.length < 8 || !/[A-Z]/.test(f.password) || !/[0-9]/.test(f.password) || !/[^A-Za-z0-9]/.test(f.password)) {
        err.textContent = 'Password must be 8+ characters with 1 uppercase letter, 1 number, and 1 special character.';
        return;
      }
      err.textContent = '';
      const u = { id: uid('u'), role: 'user', name: f.name.trim(), caption: '', contact: f.contact.trim(), username, password: f.password, joined: new Date().toISOString(), preferences: { bookingReminders: true } };
      db.users.push(u); saveDB();
      const loading = showLoading();
      setTimeout(() => {
        me = u; localStorage.setItem(SESSION_KEY, u.id); form.reset(); hideLoading(); showApp();
        toast('Welcome to dnkq, ' + u.name.split(' ')[0] + '!');
      }, 800);
      break;
    }
    case 'profile': {
      const caption = String(f.caption || '').trim();
      if (caption.length > 280) { $('#profileError').textContent = 'Description must be 280 characters or fewer.'; return; }
      if (!/^09[0-9]{9}$/.test(f.contact.trim())) { $('#profileError').textContent = 'Contact number must be exactly 11 digits and start with 09.'; return; }
      if (db.users.some(user => user.id !== me.id && user.contact === f.contact.trim())) { $('#profileError').textContent = 'Phone number already exists'; return; }
      if (f.password && (f.password.length < 8 || !/[A-Z]/.test(f.password) || !/[0-9]/.test(f.password) || !/[^A-Za-z0-9]/.test(f.password))) {
        $('#profileError').textContent = 'Password must be 8+ characters with 1 uppercase letter, 1 number, and 1 special character.';
        return;
      }
      const loading = showLoading();
      setTimeout(() => {
        me.name = f.name.trim(); me.contact = f.contact.trim();
        if (typeof f.caption === 'string') me.caption = caption;
        if (f.password) me.password = f.password;
        saveDB(); hideLoading(); toast('dnkq! Profile saved.'); render();
      }, 600);
      break;
    }
    case 'rates':
      const loading = showLoading();
      setTimeout(() => {
        db.settings.hourRate = Number(f.hourRate); db.settings.dayRate = 800;
        saveDB(); hideLoading(); toast('Court rates saved.'); render();
      }, 600);
      break;
    case 'item': {
      const loading = showLoading();
      setTimeout(() => {
        const data = { name: f.name.trim(), type: f.type, price: Number(f.price), stock: Number(f.stock) };
        if (f.id) Object.assign(db.items.find(i => i.id === f.id), data);
        else db.items.push({ id: uid('i'), ...data });
        saveDB(); hideLoading(); closeModal(); toast('Item saved.'); render();
      }, 600);
      break;
    }
    case 'inquiry': {
      const error = $('#inquiryError');
      const category = ['Inquiry', 'Suggestion'].includes(f.category) ? f.category : '';
      const message = String(f.message || '').trim();
      if (!category || message.length < 5 || message.length > 2000) {
        error.textContent = 'Choose a message type and enter a message between 5 and 2,000 characters.';
        return;
      }
      if (!mysqlAvailable) {
        error.textContent = 'The shared database is unavailable. Try again when it is back online.';
        return;
      }
      const inquiry = {
        id: uid('iq'),
        userId: me.id,
        name: me.name,
        username: me.username,
        contact: me.contact,
        category,
        message,
        created: new Date().toISOString()
      };
      db.inquiries.push(inquiry);
      await saveDB();
      if (!mysqlAvailable) {
        db.inquiries = db.inquiries.filter(entry => entry.id !== inquiry.id);
        await saveDB();
        error.textContent = 'We could not deliver your message. Please try again later.';
        return;
      }
      form.reset();
      error.textContent = '';
      toast('Your message was sent to the owners.');
      break;
    }
  }
}

document.addEventListener('click', e => {
  const el = e.target.closest('[data-action]');
  if (el) { handleAction(el, e); return; }
  if (!e.target.closest('.search-wrap')) hideSearch();
});
document.addEventListener('submit', async e => {
  const form = e.target.closest('[data-form]');
  if (form) {
    e.preventDefault();
    await databaseReady;
    await handleForm(form);
  }
});
document.addEventListener('change', e => {
  if (e.target.id === 'resDate') {
    state.resDate = e.target.value && e.target.value >= todayStr() ? e.target.value : todayStr();
    state.selHours = []; render();
  }
  if (e.target.id === 'resFilter') { state.resFilter = e.target.value; render(); }
  if (e.target.id === 'openPlayDate') {
    const selectedDate = e.target.value || todayStr();
    state.openplayDate = selectedDate < todayStr()
      ? todayStr()
      : selectedDate > demoDate(1) ? demoDate(1) : selectedDate;
    render();
  }
});
document.addEventListener('input', e => {
  if (e.target.id === 'search') runSearch(e.target.value);
  if (e.target.id === 'userFilter') { state.userFilter = e.target.value; $('#usersBody').innerHTML = usersRows(); }
  if (e.target.closest('#registerForm')) validateRegistrationField(e.target);
  if (e.target.closest('[data-form="profile"]') && e.target.name === 'contact') {
    if (!/^09[0-9]{9}$/.test(e.target.value)) {
      $('#profileError').textContent = 'Phone format: exactly 11 digits starting with 09. Example: 09123456789';
    } else if (db.users.some(user => user.id !== me.id && user.contact === e.target.value.trim())) {
      $('#profileError').textContent = 'Phone number already exists';
    } else {
      $('#profileError').textContent = '';
    }
  }
});
document.addEventListener('change', e => {
  if (e.target.id !== 'avatarInput' || !e.target.files[0]) return;
  const file = e.target.files[0];
  if (!file.type.startsWith('image/')) { toast('Choose an image file.', 'error'); return; }
  if (file.size > 2 * 1024 * 1024) { toast('Profile pictures must be 2 MB or smaller.', 'error'); return; }
  const reader = new FileReader();
  reader.onload = () => { me.avatar = reader.result; saveDB(); toast('dnkq! Profile picture updated.'); render(); };
  reader.onerror = () => toast('Could not read that image.', 'error');
  reader.readAsDataURL(file);
});
document.addEventListener('keydown', e => {
  if (e.target.id === 'search') {
    if (e.key === 'Enter' && searchHits.length) { e.preventDefault(); openHit(searchHits[0]); }
    if (e.key === 'Escape') { hideSearch(); e.target.blur(); }
  }
  if (e.key === 'Escape') closeModal();
});

async function init() {
  if (location.protocol === 'file:') {
    mysqlAvailable = false;
  } else {
    try {
      const response = await fetch('/api/state');
      if (!response.ok) throw new Error('MySQL returned HTTP ' + response.status);
      const result = await response.json();
      if (result.state) {
        localStorage.setItem(DB_KEY, JSON.stringify(result.state));
        db = loadDB();
      }
      await saveDB();
    } catch (error) {
      if (mysqlAvailable) {
        mysqlAvailable = false;
        toast("Could not connect to MySQL. Using this browser's saved data.", 'error');
        console.error('MySQL load failed:', error);
      }
    }
  }

  refreshOpenPlayAvailability();
  const savedId = localStorage.getItem(SESSION_KEY);
  const u = savedId && db.users.find(x => x.id === savedId);
  if (u) { me = u; showApp(); checkBookingReminders(); } else { showAuth(); }
  setInterval(() => {
    refreshOpenPlayAvailability();
    if (me && me.role === 'owner' && page === 'inquiries') refreshOwnerInquiries();
    else if (me) render();
  }, 60000);
  setInterval(() => { if (me) checkBookingReminders(); }, BOOKING_REMINDER_CHECK_MS);
}
const databaseReady = init();