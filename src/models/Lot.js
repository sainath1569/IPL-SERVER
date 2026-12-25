import mongoose from 'mongoose';

const { ObjectId } = mongoose.Schema.Types;

const lotSchema = new mongoose.Schema({
  auction: { type: ObjectId, ref: 'Auction', required: true },
  playerId: { type: ObjectId, ref: 'Player', default: null },
  name: { type: String, required: true },
  country: { type: String, default: '' },
  role: { type: String, default: 'Batter' },
  overseas: { type: Boolean, default: false },
  capped: { type: Boolean, default: false },
  imageUrl: { type: String, default: null },
  age: { type: Number, default: null },
  set: { type: String, default: 'Main' },
  setIndex: { type: Number, default: 0 },
  order: { type: Number, default: 0 },
  basePrice: { type: Number, required: true, min: 0 },
  status: { type: String, enum: ['pending', 'live', 'sold', 'unsold'], default: 'pending' },
  round: { type: Number, default: 1 },
  soldTo: { type: ObjectId, ref: 'Team', default: null },
  soldPrice: { type: Number, default: null },
  closedAt: { type: Date, default: null },
}, { timestamps: true });

lotSchema.index({ auction: 1, setIndex: 1, order: 1 });
lotSchema.index({ auction: 1, status: 1 });

export const Lot = mongoose.model('Lot', lotSchema);
