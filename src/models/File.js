import mongoose from 'mongoose';

const { ObjectId } = mongoose.Schema.Types;

const fileSchema = new mongoose.Schema({
  data: { type: Buffer, required: true },
  contentType: { type: String, required: true },
  size: { type: Number, required: true },
  owner: { type: ObjectId, ref: 'User', required: true },
  private: { type: Boolean, default: false },
  allowed: { type: [ObjectId], default: [] },
}, { timestamps: true });

export const File = mongoose.model('File', fileSchema);
