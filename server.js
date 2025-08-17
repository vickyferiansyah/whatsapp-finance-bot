require('dotenv').config();
const express = require('express');

console.log('🚀 Starting server...');
console.log('NODE_ENV:', process.env.NODE_ENV);
console.log('PORT:', process.env.PORT);
// --- PERBAIKAN DI SINI ---
// Mengecek kunci API utama yang baru (GEMINI_API_KEY_1)
console.log('GEMINI_API_KEYS:', process.env.GEMINI_API_KEY_1 ? 'OK' : 'MISSING');
console.log('MONGODB_URI:', process.env.MONGODB_URI ? 'OK' : 'MISSING');

const app = express();
const PORT = process.env.PORT || 3000;

// Health check endpoint
app.get('/', (req, res) => {
    res.json({ 
        status: 'WhatsApp Finance Bot is running!',
        timestamp: new Date().toISOString()
    });
});

console.log('⏳ Setting up database connection...');

// Import database (ini yang mungkin error)
try {
    const { connectDB } = require('./src/database');
    console.log('✅ Database module loaded');
    
    // Import bot (ini juga bisa error)
    const WhatsAppFinanceBot = require('./src/bot');
    console.log('✅ Bot module loaded');
    
    // Main function
    async function startApplication() {
        try {
            console.log('🚀 Starting application...');
            
            // Connect to database
            console.log('⏳ Connecting to database...');
            await connectDB();
            console.log('✅ Database connected');
            
            // Start Express server
            app.listen(PORT, () => {
                console.log(`🌐 Server running at http://localhost:${PORT}`);
            });

            // Start WhatsApp bot
            console.log('⏳ Starting WhatsApp bot...');
            const bot = new WhatsAppFinanceBot();
            await bot.start();

        } catch (error) {
            console.error('❌ Startup error:', error);
            console.error('Error details:', error.message);
            process.exit(1);
        }
    }

    // Start the application
    startApplication();
    
} catch (error) {
    console.error('❌ Module import error:', error);
    console.error('Error details:', error.message);
    
    // Fallback - jalankan server saja tanpa bot
    console.log('🔄 Running in fallback mode (server only)...');
    app.listen(PORT, () => {
        console.log(`🌐 Fallback server running at http://localhost:${PORT}`);
    });
}