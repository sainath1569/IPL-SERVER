import mongoose from 'mongoose';
import { DEFAULT_INCREMENTS } from '../lib/money.js';

const { ObjectId } = mongoose.Schema.Types;

const incrementSchema = new mongoose.Schema({ upto: { type: Number, default: null }, step: { type: Number, required: true } }, { _id: false });

const rulesSchema = new mongoose.Schema({
  purse: { type: Number, default: 1000 },
  squadMin: { type: Number, default: 11 },
  squadMax: { type: Number, default: 18 },
  overseasMax: { type: Number, default: 4 },
  increments: { type: [incrementSchema], default: () => DEFAULT_INCREMENTS.map((i) => ({ ...i })) },
  bidTimerSec: { type: Number, default: 20 },
  autoSell: { type: Boolean, default: false },
  autoRequeue: { type: Boolean, default: false }, // online mode: unsold players come back by themselves after the main list
  enforceReserve: { type: Boolean, default: true },
}, { _id: false });

const liveSchema = new mongoose.Schema({
  lotId: { type: ObjectId, default: null },
  bid: {
    type: new mongoose.Schema({ amount: Number, teamId: ObjectId, at: Date }, { _id: false }),
    default: null,
  },
  nextBid: { type: Number, default: null },
  endsAt: { type: Date, default: null },
  pausedRemainingMs: { type: Number, default: null },
  expired: { type: Boolean, default: false },
  lastResult: {
    type: new mongoose.Schema({ lotId: ObjectId, outcome: String, teamId: ObjectId, amount: Number, at: Date }, { _id: false }),
    default: null,
  },
  minBase: { type: Number, default: 0 },
  advanceAt: { type: Date, default: null }, // online mode: when the next player opens by itself
  roundOver: { type: Boolean, default: false },
  message: { type: String, default: null }, // short line the organiser puts on every screen ("Tea break")
  // in-room mode: "Going once, going twice" — sells to teamId when endsAt passes
  call: { type: new mongoose.Schema({ stage: Number, startedAt: Date, teamId: ObjectId }, { _id: false }), default: null }, // online mode: list done, unsold players waiting for the organiser
  seq: { type: Number, default: 0 },
}, { _id: false });

const auctionSchema = new mongoose.Schema({
  code: { type: String, required: true, unique: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  description: { type: String, default: '', maxlength: 2000 },
  venue: { type: String, default: '', maxlength: 200 },
  contactPhone: { type: String, default: '', maxlength: 30 },
  scheduledAt: { type: Date, required: true },
  status: { type: String, enum: ['draft', 'upcoming', 'live', 'paused', 'completed'], default: 'draft', index: true },
  organiser: { type: ObjectId, ref: 'User', required: true, index: true },
  maxTeams: { type: Number, default: 8, min: 2, max: 16 },
  entryFee: { type: Number, default: 0 },
  prize: { type: Number, default: 0 },
  paymentQrFileId: { type: ObjectId, default: null },
  bannerFileId: { type: ObjectId, default: null },
  mode: { type: String, enum: ['online', 'room'], default: 'online' }, // online: teams bid, runs itself; room: organiser takes the bids
  rules: { type: rulesSchema, default: () => ({}) },
  live: { type: liveSchema, default: () => ({}) },
}, { timestamps: true });

export const Auction = mongoose.model('Auction', auctionSchema);
