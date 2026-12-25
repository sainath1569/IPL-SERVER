import mongoose from 'mongoose';

export const PLAYER_ROLES = ['Batter', 'Bowler', 'All-rounder', 'Wicketkeeper'];

const playerSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true }, // null = shared library
  name: { type: String, required: true, trim: true, maxlength: 100 },
  country: { type: String, trim: true, default: 'India', maxlength: 60 },
  role: { type: String, enum: PLAYER_ROLES, default: 'Batter' },
  overseas: { type: Boolean, default: false },
  capped: { type: Boolean, default: false },
  age: { type: Number, default: null },
  basePrice: { type: Number, default: 20, min: 0 },
  imageUrl: { type: String, default: null },
  previousTeams: { type: [String], default: [] },
  legacyId: { type: Number, default: null, index: true }, // v1 playerId, for migration
}, { timestamps: true });

playerSchema.index({ owner: 1, name: 1 });

export const Player = mongoose.model('Player', playerSchema);
