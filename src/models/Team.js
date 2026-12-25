import mongoose from 'mongoose';

const { ObjectId } = mongoose.Schema.Types;

const teamSchema = new mongoose.Schema({
  auction: { type: ObjectId, ref: 'Auction', required: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 60 },
  shortName: { type: String, trim: true, uppercase: true, maxlength: 4, default: '' },
  color: { type: String, default: '#f5b83d' },
  logoFileId: { type: ObjectId, default: null },
  phone: { type: String, default: '', maxlength: 30 },
  ownerId: { type: ObjectId, ref: 'User', default: null, index: true },
  ownerEmail: { type: String, lowercase: true, trim: true, default: null, index: true },
  status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
  paymentProofFileId: { type: ObjectId, default: null },
  spent: { type: Number, default: 0 },
  count: { type: Number, default: 0 },
  overseasCount: { type: Number, default: 0 },
}, { timestamps: true });

export const Team = mongoose.model('Team', teamSchema);
