const mongoose = require('mongoose');

// Schema untuk User
const userSchema = new mongoose.Schema({
    phoneNumber: { type: String, required: true, unique: true },
    name: String,
    isActive: { type: Boolean, default: true },
    createdAt: { type: Date, default: Date.now }
});

// Schema untuk Transaksi
const transactionSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, enum: ['income', 'expense'], required: true },
    amount: { type: Number, required: true },
    category: { type: String, required: true },
    description: String,
    date: { type: Date, default: Date.now },
    createdAt: { type: Date, default: Date.now},
    // --- PENAMBAHAN KOLOM BARU ---
    // Untuk menyimpan ID unik dari pesan WhatsApp balasan bot
    messageId: { type: String, index: true }
});

const User = mongoose.model('User', userSchema);
const Transaction = mongoose.model('Transaction', transactionSchema);

// Fungsi untuk koneksi ke MongoDB
const connectDB = async () => {
    try {
        await mongoose.connect(process.env.MONGODB_URI);
        console.log('✅ Database connected successfully!');
    } catch (error) {
        console.error('❌ Database connection failed:', error.message);
        process.exit(1);
    }
};

// Langsung ekspor semua dalam satu objek
module.exports = { User, Transaction, connectDB };