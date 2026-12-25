import mongoose from 'mongoose';

const { ObjectId } = mongoose.Schema.Types;

const bidSchema = new mongoose.Schema({
  auction: { type: ObjectId, required: true },
  lot: { type: ObjectId, required: true },
  team: { type: ObjectId, required: true },
  amount: { type: Number, required: true },
  by: { type: ObjectId, default: null },
  at: { type: Date, default: Date.now },
});

bidSchema.index({ lot: 1, at: -1 });
bidSchema.index({ auction: 1 });

export const Bid = mongoose.model('Bid', bidSchema);
