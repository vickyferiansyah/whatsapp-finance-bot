// src/gemini.js
const { GoogleGenerativeAI } = require('@google/generative-ai');

class GeminiService {
    constructor() {
        this.apiKeys = [
            process.env.GEMINI_API_KEY_1,
            process.env.GEMINI_API_KEY_2,
            process.env.GEMINI_API_KEY_3,
            process.env.GEMINI_API_KEY_4
        ].filter(key => key);

        if (this.apiKeys.length === 0) {
            throw new Error("Tidak ada GEMINI_API_KEY yang ditemukan di file .env dengan format GEMINI_API_KEY_1, dst.");
        }

        this.currentKeyIndex = 0;
        this.genAI = new GoogleGenerativeAI(this.apiKeys[this.currentKeyIndex]);
        this.model = this.genAI.getGenerativeModel({ model: "gemini-1.5-flash-latest" });
        
        console.log(`🤖 Gemini Service siap dengan ${this.apiKeys.length} API keys.`);

        this.requestQueue = [];
        this.isProcessing = false;
        this.delay = 2000;
    }

    _rotateKey() {
        this.currentKeyIndex = (this.currentKeyIndex + 1) % this.apiKeys.length;
        this.genAI = new GoogleGenerativeAI(this.apiKeys[this.currentKeyIndex]);
        this.model = this.genAI.getGenerativeModel({ model: "gemini-1.5-flash-latest" });
        console.log(`🔑 Kuota habis, beralih ke API Key index: ${this.currentKeyIndex}`);
        return this.currentKeyIndex === 0;
    }
    
    async analyzeMessage(message) {
        return new Promise((resolve) => {
            this.requestQueue.push({ type: 'analyze', message, resolve });
            this._processQueue();
        });
    }

    async analyzeUpdateMessage(message) {
        return new Promise((resolve) => {
            this.requestQueue.push({ type: 'update', message, resolve });
            this._processQueue();
        });
    }

    async _processQueue() {
        if (this.isProcessing || this.requestQueue.length === 0) return;
        this.isProcessing = true;
        const { type, message, resolve } = this.requestQueue.shift();
        try {
            let result;
            if (type === 'update') {
                result = await this._callGeminiUpdateAPI(message);
            } else {
                result = await this._callGeminiAPI(message);
            }
            resolve(result);
        } catch (error) {
            console.error('❌ Error in queue processing:', error.message);
            resolve([{ action: "help" }]); // Pastikan fallback juga array
        } finally {
            setTimeout(() => {
                this.isProcessing = false;
                this._processQueue();
            }, this.delay);
        }
    }

    async _callGeminiAPI(message, retries = 3) {
        // === OVERRIDE: perintah ekspor ke Google Sheets harus jadi export_to_sheets ===
        try {
            const msgLower = String(message || '').toLowerCase();
            const hasVerb = /(kirim(?:kan)?|ekspor|export)/.test(msgLower);
            const hasSheets = /(ke\s*)?(google\s*)?sheet?s/.test(msgLower);
            if (hasVerb && hasSheets) {
                // Coba deteksi bulan/tahun:
                // - 03/25 atau 3-2025
                // - nama bulan ID/EN/abbr, default tahun berjalan jika tidak disebut
                let targetISO = null;

                // numeric
                const m1 = msgLower.match(/(\d{1,2})[\/\-](\d{2,4})/);
                if (m1) {
                    let mm = parseInt(m1[1], 10); let yy = parseInt(m1[2], 10);
                    if (yy < 100) yy += 2000;
                    if (mm >= 1 && mm <= 12) {
                        targetISO = `${yy}-${String(mm).padStart(2,'0')}-01`;
                    }
                } else {
                    // month name
                    const id = ['januari','februari','maret','april','mei','juni','juli','agustus','september','oktober','november','desember'];
                    const en = ['january','february','march','april','may','june','july','august','september','october','november','december'];
                    const abbr = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
                    const abbrId = ['jan','feb','mar','apr','mei','jun','jul','agu','sep','okt','nov','des'];
                    const monthNames = [...id, ...en, ...abbr, ...abbrId];
                    let foundIndex = -1;
                    let foundName = null;
                    for (let i = 0; i < monthNames.length; i++) {
                        const name = monthNames[i];
                        if (msgLower.includes(name)) { foundName = name; break; }
                    }
                    if (foundName) {
                        // map name to month index
                        const map = new Map();
                        id.forEach((n,i)=> map.set(n, i));
                        en.forEach((n,i)=> map.set(n, i));
                        abbr.forEach((n,i)=> map.set(n, i));
                        abbrId.forEach((n,i)=> map.set(n, i));
                        foundIndex = map.get(foundName);

                        // cari tahun setelah nama; jika tidak ada → tahun berjalan
                        const after = msgLower.slice(msgLower.indexOf(foundName) + foundName.length);
                        const yr = (after.match(/(\d{2,4})/) || [])[1];
                        let year;
                        if (yr) {
                            year = parseInt(yr, 10);
                            if (year < 100) year += 2000;
                        } else {
                            year = new Date().getFullYear();
                        }
                        targetISO = `${year}-${String(foundIndex + 1).padStart(2,'0')}-01`;
                    }
                }

                return [{
                    action: "export_to_sheets",
                    amount: null,
                    category: null,
                    description: null,
                    targetDate: targetISO
                }];
            }
        } catch(e) { /* ignore override parsing errors */ }

        try {
            const today = new Date();
            const todayFormatted = today.toLocaleDateString('id-ID', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });

            const prompt = `
Anda adalah AI parser JSON super canggih. Tugas Anda adalah mengubah pesan pengguna terkait pemasukan/pengeluaran/saldo/laporan menjadi format JSON. Respon HARUS HANYA berupa JSON.
Informasi Waktu: Hari ini adalah ${todayFormatted}.

ATURAN KERAS TAMBAHAN:
- Jika pesan mengandung kata "sheet", "sheets", "google sheets", "ekspor", atau "export", maka **SELALU** keluarkan action "export_to_sheets" (bukan "get_report").
- Jika ada informasi bulan/tahun (mis. "Maret 2025", "03/25"), isi "targetDate" ke tanggal pertama bulan tersebut (YYYY-MM-01).
- Jika hanya menyebut **nama bulan tanpa tahun** (mis. "laporan bulan Maret"), maka gunakan **tahun berjalan** dan set "targetDate" = "YYYY-03-01".

Pesan Pengguna: "${message}"

--- ATURAN & STRUKTUR JSON ---
1.  **Struktur Output**: Jika ada beberapa transaksi, berikan SEBUAH ARRAY dari objek JSON. Jika hanya satu, tetap berikan ARRAY berisi satu objek.
    \`\`\`json
    [
      {
        "action": "add_income|add_expense|get_balance|get_report|get_full_report|export_to_sheets|help",
        "amount": Angka (Integer) atau null,
        "category": "String atau null",
        "description": "String atau null",
        "targetDate": "YYYY-MM-DD" atau null
      }
    ]
    \`\`\`
2.  **Kategori Cerdas & Fleksibel (SANGAT PENTING!)**:
    * Klasifikasikan setiap pengeluaran ke dalam kategori yang paling logis.
    * Berikut adalah panduan kategori, gunakan ini untuk menalar:
        - **Makanan**: Semua jenis makanan jadi (nasi padang, seblak, KFC, McDonalds).
        - **Minuman**: Semua jenis minuman (kopi, Starbucks, boba, Mixue, air galon).
        - **Transportasi**: Biaya perjalanan (bensin, Gojek, Grab, parkir, tol).
        - **Kebutuhan Rumah Tangga**: Kebutuhan rutin bulanan (token listrik, bayar air/PDAM, sabun, sampo, beras, gas).
        - **Pakaian**: Item fashion (baju, kemeja, celana, sepatu, tas).
        - **Perabotan**: Furnitur atau alat besar rumah (meja, kursi, lemari, kasur, AC).
        - **Elektronik**: Gadget atau perangkat elektronik (HP, TV, kulkas, laptop, smartwatch).
        - **Hiburan**: Rekreasi (nonton bioskop, tiket konser, langganan Netflix/Spotify).
        - **Kesehatan**: Biaya medis (obat, dokter, rumah sakit).
        - **Pendidikan**: Biaya sekolah atau kursus (buku, spp).
        - **Belanja Online**: Gunakan untuk e-commerce jika barangnya tidak spesifik. Jika spesifik (misal: "beli snack di shopee"), gunakan kategori yang lebih detail.
    * Jika tidak ada kategori spesifik untuk pemasukan, gunakan **'Pemasukan'**. Jika tidak ada untuk pengeluaran, gunakan **'Lain-lain'**.
3.  **Lainnya**: Ikuti semua aturan lain tentang Analisis Waktu, Ekstraksi Angka, Kapitalisasi, dan Brand yang sudah ada.

--- CONTOH KASUS ---
-   Pesan: "pemasukan bulan lalu 500rb" -> [{"action": "add_income", "amount": 500000, "category": "Pemasukan", "description": null, "targetDate": "2025-07-15"}]
-   Pesan: "pengeluaran 2jt untuk beli hp baru" -> [{"action": "add_expense", "amount": 2000000, "category": "Elektronik", "description": "Beli hp baru", "targetDate": null}]
-   Pesan: "bayar listrik 200rb" -> [{"action": "add_expense", "amount": 200000, "category": "Kebutuhan Rumah Tangga", "description": "Listrik", "targetDate": null}]
-   Pesan: "beli baju di uniqlo 350k" -> [{"action": "add_expense", "amount": 350000, "category": "Pakaian", "description": "Baju di Uniqlo", "targetDate": null}]
-   Pesan: "laporan juli 2025" -> [{"action": "get_full_report", "amount": null, "category": null, "description": null, "targetDate": "2025-07-01"}]

Sekarang, analisis pesan pengguna di atas dan berikan HANYA JSON (selalu dalam format array).
`;
            const result = await this.model.generateContent(prompt);
            const responseText = result.response.text();
            let cleanResponse = responseText.replace(/```json\n?|\n?```/g, '').trim();
            
            if (!cleanResponse.startsWith('[')) {
                cleanResponse = `[${cleanResponse}]`;
            }

            console.log(`✅ Respons Cerdas dari Gemini (Key Index ${this.currentKeyIndex}):`, cleanResponse);
            return JSON.parse(cleanResponse);
        } catch (error) {
            if (error.status === 429) {
                console.warn(`⚠️ Kuota habis untuk API Key index: ${this.currentKeyIndex}`);
                const allKeysTried = this._rotateKey();
                if (allKeysTried) {
                    console.error("❌ Semua API Key telah mencapai limit kuota harian.");
                    throw error;
                }
                return this._callGeminiAPI(message, retries);
            } else if (error.status === 503 && retries > 0) {
                console.warn(`⚠️ Server sibuk (503), mencoba lagi dalam 5 detik... (Sisa percobaan: ${retries - 1})`);
                await new Promise(resolve => setTimeout(resolve, 5000));
                return this._callGeminiAPI(message, retries - 1);
            }
            throw error;
        }
    }
    
    async _callGeminiUpdateAPI(message, retries = 3) {
       try {
            const prompt = `
Tugas Anda adalah menganalisis pesan balasan (reply) dari pengguna terhadap satu transaksi lalu mengubahnya ke dalam format JSON. JANGAN berikan teks tambahan, HANYA JSON.
Pesan balasan pengguna: "${message}".

--- PILIHAN AKSI & STRUKTUR JSON ---

1.  Jika pengguna ingin **MENGHAPUS** transaksi (kata kunci: "hapus", "delete", "hilangkan"):
    { "action": "delete_transaction" }

2.  Jika pengguna ingin **MENGEDIT** transaksi (kata kunci: "edit", "ganti", "ubah", "koreksi"):
    Analisis pesan untuk detail baru seperti saat membuat transaksi baru.
    {
      "action": "edit_transaction",
      "type": "income|expense",
      "amount": Angka (Integer),
      "category": "String",
      "description": "String atau null"
    }

3.  Jika pengguna hanya ingin **UPDATE DESKRIPSI** (kata kunci: "keterangan", "deskripsi", "desc"):
    {
      "action": "update_description",
      "description": "String"
    }

4.  Jika tidak jelas, hiraukan.
    { "action": "ignore" }

--- CONTOH KASUS ---
-   Pesan: "hapus ini" -> {"action": "delete_transaction"}
-   Pesan: "keterangan: makan siang sama teman" -> {"action": "update_description", "description": "Makan siang sama teman"}
-   Pesan: "edit jadi pemasukan 150rb dari freelance" -> {"action": "edit_transaction", "type": "income", "amount": 150000, "category": "Freelance", "description": null}
-   Pesan: "ganti jadi pengeluaran 25k buat parkir" -> {"action": "edit_transaction", "type": "expense", "amount": 25000, "category": "Transportasi", "description": "Parkir"}

Sekarang, analisis pesan balasan pengguna di atas dan berikan HANYA JSON.
`;
            const result = await this.model.generateContent(prompt);
            const responseText = result.response.text();
            const cleanResponse = responseText.replace(/```json\n?|\n?```/g, '').trim();
            console.log(`✅ Respons Update dari Gemini (Key Index ${this.currentKeyIndex}):`, cleanResponse);
            return JSON.parse(cleanResponse);
        } catch (error) {
            if (error.status === 429) {
                console.warn(`⚠️ Kuota habis untuk API Key index: ${this.currentKeyIndex}`);
                const allKeysTried = this._rotateKey();
                if (allKeysTried) {
                    console.error("❌ Semua API Key telah mencapai limit kuota harian.");
                    throw error;
                }
                return this._callGeminiUpdateAPI(message, retries);
            } else if (error.status === 503 && retries > 0) {
                console.warn(`⚠️ Server sibuk (503), mencoba lagi dalam 5 detik... (Sisa percobaan: ${retries - 1})`);
                await new Promise(resolve => setTimeout(resolve, 5000));
                return this._callGeminiUpdateAPI(message, retries - 1);
            }
            throw error;
        }
    }
}

module.exports = new GeminiService();