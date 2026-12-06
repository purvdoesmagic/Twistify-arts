import { Schema, model, models } from "mongoose";

export const supportTopics = ["damaged_or_wrong_item", "refund_or_return", "cancellation", "delivery", "payment", "custom_order", "other"] as const;

const supportRequestSchema = new Schema(
  {
    topic: { type: String, required: true, enum: supportTopics },
    message: { type: String, required: true, trim: true, maxlength: 2000 },
    orderReference: { type: String, trim: true, maxlength: 100 },
    name: { type: String, trim: true, maxlength: 100 },
    email: { type: String, required: true, lowercase: true, trim: true, maxlength: 200 },
    userId: { type: Schema.Types.ObjectId, ref: "User" },
    status: { type: String, enum: ["open", "resolved"], default: "open" },
  },
  { timestamps: true, versionKey: false },
);

export const SupportRequest = models.SupportRequest ?? model("SupportRequest", supportRequestSchema);
