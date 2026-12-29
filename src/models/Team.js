import mongoose from 'mongoose';

const { ObjectId } = mongoose.Schema.Types;

const teamSchema = new mongoose.Schema({
  auction: { type: ObjectId, ref: 'Auction', required: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 60 },
  shortName: { type: String, trim: true, uppercase: true, maxlength: 4, default: '' },
  color: { type: String, default: '#f5b83d' },
  logoFileId: { type: ObjectId, default: null },
  logoUrl: { type: String, default: null }, // built-in team logos shipped with the web app, e.g. /teams/CSK.png
  phone: { type: String, default: '', maxlength: 30 },
  ownerId: { type: ObjectId, ref: 'User', default: null, index: true },
  ownerEmail: { type: String, lowercase: true, trim: true, default: null, index: true },
  status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
  claimOf: { type: ObjectId, default: null }, // a join request for a ready-made team nobody owns yet; that team stays until the request is approved
  paymentProofFileId: { type: ObjectId, default: null },
  spent: { type: Number, default: 0 },
  count: { type: Number, default: 0 },
  overseasCount: { type: Number, default: 0 },
  purseAdjust: { type: Number, default: 0 }, // organiser's bonus (+) or penalty (−) on top of the auction purse, lakhs
  adjustments: { type: [new mongoose.Schema({ amount: Number, note: String, at: Date }, { _id: false })], default: [] },
  done: { type: Boolean, default: false }, // the team said its squad is complete
}, { timestamps: true });

export const Team = mongoose.model('Team', teamSchema);
