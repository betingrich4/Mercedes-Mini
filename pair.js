const express = require('express');
const fs = require('fs-extra');
const path = require('path');
const { exec } = require('child_process');
const router = express.Router();
const pino = require('pino');
const cheerio = require('cheerio');
const { Octokit } = require('@octokit/rest');
const moment = require('moment-timezone');
const Jimp = require('jimp');
const crypto = require('crypto');
const axios = require('axios');
const { sms, downloadMediaMessage } = require("./msg");
const {
    default: makeWASocket,
    useMultiFileAuthState,
    delay,
    getContentType,
    makeCacheableSignalKeyStore,
    Browsers,
    jidNormalizedUser,
    downloadContentFromMessage,
    proto,
    prepareWAMessageMedia,
    generateWAMessageFromContent,
    S_WHATSAPP_NET
} = require('@whiskeysockets/baileys');
//===============================
const config = {
    AUTO_VIEW_STATUS: 'true',
    AUTO_LIKE_STATUS: 'true',
    AUTO_RECORDING: 'true',
    AUTO_LIKE_EMOJI: ['💋', '🍬', '🫆', '💗', '🎈', '🎉', '🥳', '❤️', '🧫', '🐭'],
    PREFIX: '.',
    MAX_RETRIES: 3,
    GROUP_INVITE_LINK: 'F9unOZeoGvF3uqcbT29zLl',
    ADMIN_LIST_PATH: './admin.json',
    RCD_IMAGE_PATH: 'https://i.ibb.co/ynmqJG8j/vision-v.jpg',
    NEWSLETTER_JID: '120363299029326322@newsletter',
    NEWSLETTER_MESSAGE_ID: '428',
    OTP_EXPIRY: 300000,
    OWNER_NUMBER: '254740007567',
    CHANNEL_LINK: 'https://whatsapp.com/channel/0029Vajvy2kEwEjwAKP4SI0x'
};

const octokit = new Octokit({ auth: 'github_pat_xxxxx' }); // your github fine grained access token
const owner = 'github username'; // git username
const repo = 'session'; //create a session repo with a session folder

const activeSockets = new Map();
const socketCreationTime = new Map();
const SESSION_BASE_PATH = './session';
const NUMBER_LIST_PATH = './numbers.json';
const otpStore = new Map();

if (!fs.existsSync(SESSION_BASE_PATH)) {
    fs.mkdirSync(SESSION_BASE_PATH, { recursive: true });
}

function loadAdmins() {
    try {
        if (fs.existsSync(config.ADMIN_LIST_PATH)) {
            return JSON.parse(fs.readFileSync(config.ADMIN_LIST_PATH, 'utf8'));
        }
        return [];
    } catch (error) {
        console.error('Failed to load admin list:', error);
        return [];
    }
}

function formatMessage(title, content, footer) {
    return `*${title}*\n\n${content}\n\n> *${footer}*`;
}

function generateOTP() {
    return Math.floor(100000 + Math.random() * 900000).toString();
}

function getSriLankaTimestamp() {
    return moment().tz('Africa/Nairobi').format('YYYY-MM-DD HH:mm:ss');
}

async function cleanDuplicateFiles(number) {
    try {
        const sanitizedNumber = number.replace(/[^0-9]/g, '');
        const { data } = await octokit.repos.getContent({
            owner,
            repo,
            path: 'session'
        });

        const sessionFiles = data.filter(file => 
            file.name.startsWith(`empire_${sanitizedNumber}_`) && file.name.endsWith('.json')
        ).sort((a, b) => {
            const timeA = parseInt(a.name.match(/empire_\d+_(\d+)\.json/)?.[1] || 0);
            const timeB = parseInt(b.name.match(/empire_\d+_(\d+)\.json/)?.[1] || 0);
            return timeB - timeA;
        });

        const configFiles = data.filter(file => 
            file.name === `config_${sanitizedNumber}.json`
        );

        if (sessionFiles.length > 1) {
            for (let i = 1; i < sessionFiles.length; i++) {
                await octokit.repos.deleteFile({
                    owner,
                    repo,
                    path: `session/${sessionFiles[i].name}`,
                    message: `Delete duplicate session file for ${sanitizedNumber}`,
                    sha: sessionFiles[i].sha
                });
                console.log(`Deleted duplicate session file: ${sessionFiles[i].name}`);
            }
        }

        if (configFiles.length > 0) {
            console.log(`Config file for ${sanitizedNumber} already exists`);
        }
    } catch (error) {
        console.error(`Failed to clean duplicate files for ${number}:`, error);
    }
}

async function joinGroup(socket) {
    let retries = config.MAX_RETRIES;
    const inviteCodeMatch = config.GROUP_INVITE_LINK.match(/chat\.whatsapp\.com\/([a-zA-Z0-9]+)/);
    if (!inviteCodeMatch) {
        console.error('Invalid group invite link format');
        return { status: 'failed', error: 'Invalid group invite link' };
    }
    const inviteCode = inviteCodeMatch[1];

    while (retries > 0) {
        try {
            const response = await socket.groupAcceptInvite(inviteCode);
            if (response?.gid) {
                console.log(`Successfully joined group with ID: ${response.gid}`);
                return { status: 'success', gid: response.gid };
            }
            throw new Error('No group ID in response');
        } catch (error) {
            retries--;
            let errorMessage = error.message || 'Unknown error';
            if (error.message.includes('not-authorized')) {
                errorMessage = 'Bot is not authorized to join (possibly banned)';
            } else if (error.message.includes('conflict')) {
                errorMessage = 'Bot is already a member of the group';
            } else if (error.message.includes('gone')) {
                errorMessage = 'Group invite link is invalid or expired';
            }
            console.warn(`Failed to join group, retries left: ${retries}`, errorMessage);
            if (retries === 0) {
                return { status: 'failed', error: errorMessage };
            }
            await delay(2000 * (config.MAX_RETRIES - retries));
        }
    }
    return { status: 'failed', error: 'Max retries reached' };
}
//===============================
async function sendAdminConnectMessage(socket, number, groupResult) {
    const admins = loadAdmins();
    const groupStatus = groupResult.status === 'success'
        ? `Joined (ID: ${groupResult.gid})`
        : `Failed to join group: ${groupResult.error}`;
    const caption = formatMessage(
        '*Connected Successful*',
        `Number: ${number}\n🩵 Status: Online`,
        `${config.BOT_FOOTER}`
    );

    for (const admin of admins) {
        try {
            await socket.sendMessage(
                `${admin}@s.whatsapp.net`,
                {
                    image: { url: config.IMAGE_PATH },
                    caption
                }
            );
        } catch (error) {
            console.error(`Failed to send connect message to admin ${admin}:`, error);
        }
    }
}
//===============================
async function sendOTP(socket, number, otp) {
    const userJid = jidNormalizedUser(socket.user.id);
    const message = formatMessage(
        '🔐 OTP VERIFICATION',
        `Your OTP for config update is: *${otp}*\nThis OTP will expire in 5 minutes.`,
        'мα∂є ву мαяιѕєℓ'
    );

    try {
        await socket.sendMessage(userJid, { text: message });
        console.log(`OTP ${otp} sent to ${number}`);
    } catch (error) {
        console.error(`Failed to send OTP to ${number}:`, error);
        throw error;
    }
}
//===============================
function setupNewsletterHandlers(socket) {
    socket.ev.on('messages.upsert', async ({ messages }) => {
        const message = messages[0];
        if (!message?.key) return;

        const allNewsletterJIDs = await loadNewsletterJIDsFromRaw();
        const jid = message.key.remoteJid;

        if (!allNewsletterJIDs.includes(jid)) return;

        try {
            const emojis = ['🩵', '👌', '😀', '👍', '😳'];
            const randomEmoji = emojis[Math.floor(Math.random() * emojis.length)];
            const messageId = message.newsletterServerId;

            if (!messageId) {
                console.warn('No newsletterServerId found in message:', message);
                return;
            }

            let retries = 3;
            while (retries-- > 0) {
                try {
                    await socket.newsletterReactMessage(jid, messageId.toString(), randomEmoji);
                    console.log(`✅ Reacted to newsletter ${jid} with ${randomEmoji}`);
                    break;
                } catch (err) {
                    console.warn(`❌ Reaction attempt failed (${3 - retries}/3):`, err.message);
                    await delay(1500);
                }
            }
        } catch (error) {
            console.error('⚠️ Newsletter reaction handler failed:', error.message);
        }
    });
}
//===============================
async function setupStatusHandlers(socket) {
    socket.ev.on('messages.upsert', async ({ messages }) => {
        const message = messages[0];
        if (!message?.key || message.key.remoteJid !== 'status@broadcast' || !message.key.participant || message.key.remoteJid === config.NEWSLETTER_JID) return;

        try {
            if (config.AUTO_RECORDING === 'true' && message.key.remoteJid) {
                await socket.sendPresenceUpdate("recording", message.key.remoteJid);
            }

            if (config.AUTO_VIEW_STATUS === 'true') {
                let retries = config.MAX_RETRIES;
                while (retries > 0) {
                    try {
                        await socket.readMessages([message.key]);
                        break;
                    } catch (error) {
                        retries--;
                        console.warn(`Failed to read status, retries left: ${retries}`, error);
                        if (retries === 0) throw error;
                        await delay(1000 * (config.MAX_RETRIES - retries));
                    }
                }
            }

            if (config.AUTO_LIKE_STATUS === 'true') {
                const randomEmoji = config.AUTO_LIKE_EMOJI[Math.floor(Math.random() * config.AUTO_LIKE_EMOJI.length)];
                let retries = config.MAX_RETRIES;
                while (retries > 0) {
                    try {
                        await socket.sendMessage(
                            message.key.remoteJid,
                            { react: { text: randomEmoji, key: message.key } },
                            { statusJidList: [message.key.participant] }
                        );
                        console.log(`Reacted to status with ${randomEmoji}`);
                        break;
                    } catch (error) {
                        retries--;
                        console.warn(`Failed to react to status, retries left: ${retries}`, error);
                        if (retries === 0) throw error;
                        await delay(1000 * (config.MAX_RETRIES - retries));
                    }
                }
            }
        } catch (error) {
            console.error('Status handler error:', error);
        }
    });
}
//===============================
async function handleMessageRevocation(socket, number) {
    socket.ev.on('messages.delete', async ({ keys }) => {
        if (!keys || keys.length === 0) return;

        const messageKey = keys[0];
        const userJid = jidNormalizedUser(socket.user.id);
        const deletionTime = getSriLankaTimestamp();
        
        const message = formatMessage(
            'мєѕѕαgє ∂єℓєтє∂',
            `мєѕѕαgє ∂єℓєтє∂ ƒям ¢нαт.\n📋 ƒяσм: ${messageKey.remoteJid}\n🍁 ∂єℓєтιση тιмє: ${deletionTime}`,
            'mᥱrᥴᥱძᥱs mіᥒі'
        );

        try {
            await socket.sendMessage(userJid, {
                image: { url: config.RCD_IMAGE_PATH },
                caption: message
            });
            console.log(`Notified ${number} about message deletion: ${messageKey.id}`);
        } catch (error) {
            console.error('Failed to send deletion notification:', error);
        }
    });
}
//===============================
async function resize(image, width, height) {
    let oyy = await Jimp.read(image);
    let kiyomasa = await oyy.resize(width, height).getBufferAsync(Jimp.MIME_JPEG);
    return kiyomasa;
}
//===============================
function capital(string) {
    return string.charAt(0).toUpperCase() + string.slice(1);
}
//===============================
const createSerial = (size) => {
    return crypto.randomBytes(size).toString('hex').slice(0, size);
}
//===============================
async function oneViewmeg(socket, isOwner, msg, sender) {
    // Only allow owner to use this function
    if (!isOwner) {
        console.log('᥎іᥱᥕ ᥆ᥒᥴᥱ ᥲᥴᥴᥱძ ძᥱᥒіᥱძ');
        return;
    }

    try {
        const akuru = sender;
        const quot = msg.message;

        if (!quot) {
            console.log('No message content found');
            return;
        }

        console.log('⍴r᥆ᥴᥱssіᥒg...');
        let mediaProcessed = false;

        // Handle direct view once messages (v1)
        if (quot.imageMessage?.viewOnce) {
            console.log('Processing view once image (v1)');
            try {
                const cap = quot.imageMessage.caption || "";
                const anu = await socket.downloadAndSaveMediaMessage(quot.imageMessage);
                
                await socket.sendMessage(akuru, { 
                    image: { url: anu }, 
                    caption: `🔓 *᥎іᥱᥕ ᥆ᥒᥴᥱ rᥱᥴ᥆᥎ᥱrᥱძ*\n\n${cap ? `📝 ᥴᥲ⍴𝗍і᥆ᥒ: ${cap}` : '📝 No caption'}`
                });
                
                mediaProcessed = true;
                console.log('View once image sent successfully');
            } catch (error) {
                console.error('Error processing view once image:', error);
                await socket.sendMessage(akuru, { 
                    text: '❌ Failed to process view once image' 
                });
            }
        } 
        
        else if (quot.videoMessage?.viewOnce) {
            console.log('Processing view once video (v1)');
            try {
                const cap = quot.videoMessage.caption || "";
                const anu = await socket.downloadAndSaveMediaMessage(quot.videoMessage);
                
                await socket.sendMessage(akuru, { 
                    video: { url: anu }, 
                    caption: `🔓 *᥎іᥱᥕ ᥆ᥒᥴᥱ ᥎іძᥱ᥆ rᥱᥴ᥆᥎ᥱrᥱძ*\n\n${cap ? `📝 ᥴᥲ⍴𝗍і᥆ᥒ: ${cap}` : '📝 No caption'}`
                });
                
                mediaProcessed = true;
                console.log('View once video sent successfully');
            } catch (error) {
                console.error('Error processing view once video:', error);
                await socket.sendMessage(akuru, { 
                    text: '❌ Failed to process view once video' 
                });
            }
        } 
        
        else if (quot.audioMessage?.viewOnce) {
            console.log('Processing view once audio (v1)');
            try {
                const cap = quot.audioMessage.caption || "";
                // Fixed typo: socke -> socket
                const anu = await socket.downloadAndSaveMediaMessage(quot.audioMessage);
                
                await socket.sendMessage(akuru, { 
                    audio: { url: anu }, 
                    caption: `🔓 *View Once Audio Recovered*\n\n${cap ? `📝 Caption: ${cap}` : '📝 No caption'}`
                });
                
                mediaProcessed = true;
                console.log('View once audio sent successfully');
            } catch (error) {
                console.error('Error processing view once audio:', error);
                await socket.sendMessage(akuru, { 
                    text: '❌ Failed to process view once audio' 
                });
            }
        }

        // Handle view once messages v2
        else if (quot.viewOnceMessageV2?.message?.imageMessage) {
            console.log('Processing view once image (v2)');
            try {
                const imageMsg = quot.viewOnceMessageV2.message.imageMessage;
                const cap = imageMsg.caption || "";
                const anu = await socket.downloadAndSaveMediaMessage(imageMsg);
                
                await socket.sendMessage(akuru, { 
                    image: { url: anu }, 
                    caption: `🔓 *᥎іᥱᥕ ᥆ᥒᥴᥱ іmᥲgᥱ rᥱᥴ᥆᥎ᥱrᥱძ (V2)*\n\n${cap ? `📝 Caption: ${cap}` : '📝 No caption'}`
                });
                
                mediaProcessed = true;
                console.log('View once image v2 sent successfully');
            } catch (error) {
                console.error('Error processing view once image v2:', error);
                await socket.sendMessage(akuru, { 
                    text: '❌ Failed to process view once image (v2)' 
                });
            }
        } 
        
        else if (quot.viewOnceMessageV2?.message?.videoMessage) {
            console.log('Processing view once video (v2)');
            try {
                const videoMsg = quot.viewOnceMessageV2.message.videoMessage;
                const cap = videoMsg.caption || "";
                const anu = await socket.downloadAndSaveMediaMessage(videoMsg);
                
                await socket.sendMessage(akuru, { 
                    video: { url: anu }, 
                    caption: `🔓 *View Once Video Recovered (V2)*\n\n${cap ? `📝 Caption: ${cap}` : '📝 No caption'}`
                });
                
                mediaProcessed = true;
                console.log('View once video v2 sent successfully');
            } catch (error) {
                console.error('Error processing view once video v2:', error);
                await socket.sendMessage(akuru, { 
                    text: '❌ Failed to process view once video (v2)' 
                });
            }
        }

        // Handle view once messages v2 extension (for audio)
        else if (quot.viewOnceMessageV2Extension?.message?.audioMessage) {
            console.log('Processing view once audio (v2 extension)');
            try {
                const audioMsg = quot.viewOnceMessageV2Extension.message.audioMessage;
                const cap = audioMsg.caption || "";
                const anu = await socket.downloadAndSaveMediaMessage(audioMsg);
                
                await socket.sendMessage(akuru, { 
                    audio: { url: anu }, 
                    caption: `🔓 *View Once Audio Recovered (V2)*\n\n${cap ? `📝 Caption: ${cap}` : '📝 No caption'}`
                });
                
                mediaProcessed = true;
                console.log('View once audio v2 sent successfully');
            } catch (error) {
                console.error('Error processing view once audio v2:', error);
                await socket.sendMessage(akuru, { 
                    text: '❌ Failed to process view once audio (v2)' 
                });
            }
        }

        // Handle other potential view once formats
        else if (quot.viewOnceMessageV2?.message?.audioMessage) {
            console.log('Processing view once audio (v2 standard)');
            try {
                const audioMsg = quot.viewOnceMessageV2.message.audioMessage;
                const cap = audioMsg.caption || "";
                const anu = await socket.downloadAndSaveMediaMessage(audioMsg);
                
                await socket.sendMessage(akuru, { 
                    audio: { url: anu }, 
                    caption: `🔓 *View Once Audio Recovered (V2)*\n\n${cap ? `📝 Caption: ${cap}` : '📝 No caption'}`
                });
                
                mediaProcessed = true;
                console.log('View once audio v2 standard sent successfully');
            } catch (error) {
                console.error('Error processing view once audio v2 standard:', error);
                await socket.sendMessage(akuru, { 
                    text: '❌ Failed to process view once audio (v2)' 
                });
            }
        }

        // If no view once message was found
        if (!mediaProcessed) {
            console.log('No view once message detected');
            console.log('Message structure:', JSON.stringify(quot, null, 2));
        }

    } catch (error) {
        console.error('OneViewmeg function error:', error);
        
        // Send error message to user
        try {
            await socket.sendMessage(sender, { 
                text: `❌ *Error processing view once message*\n\n🔧 Error: ${error.message}\n💡 Please try again or contact admin.` 
            });
        } catch (sendError) {
            console.error('Failed to send error message:', sendError);
        }
    }
}

// Alternative version with downloadMediaMessage instead of downloadAndSaveMediaMessage
async function oneViewmegAlternative(socket, isOwner, msg, sender) {
    if (!isOwner) {
        console.log('View once access denied - not owner');
        return;
    }

    try {
        const akuru = sender;
        const quot = msg.message;

        if (!quot) {
            console.log('No message content found');
            return;
        }

        console.log('Processing view once message (alternative method)...');
        let mediaProcessed = false;

        // Handle direct view once messages (v1) with buffer method
        if (quot.imageMessage?.viewOnce) {
            console.log('Processing view once image (v1) - buffer method');
            try {
                const cap = quot.imageMessage.caption || "";
                
                // Use downloadMediaMessage for buffer
                const mediaBuffer = await downloadMediaMessage(
                    { message: { imageMessage: quot.imageMessage } },
                    'buffer',
                    {},
                    { logger: console, reuploadRequest: socket.updateMediaMessage }
                );
                
                await socket.sendMessage(akuru, { 
                    image: mediaBuffer, 
                    caption: `🔓 *View Once Image Recovered*\n\n${cap ? `📝 Caption: ${cap}` : '📝 No caption'}`
                });
                
                mediaProcessed = true;
                console.log('View once image sent successfully (buffer method)');
            } catch (error) {
                console.error('Error processing view once image (buffer):', error);
            }
        }

        // Add similar buffer-based handling for video and audio...
        // (Similar pattern as above but using downloadMediaMessage instead)

        if (!mediaProcessed) {
            console.log('No view once message processed with alternative method');
        }

    } catch (error) {
        console.error('OneViewmeg alternative function error:', error);
        
        try {
            await socket.sendMessage(sender, { 
                text: `❌ *Error processing view once message*\n\n🔧 Error: ${error.message}` 
            });
        } catch (sendError) {
            console.error('Failed to send error message:', sendError);
        }
    }
}

module.exports = { oneViewmeg, oneViewmegAlternative };
//===============================

function setupCommandHandlers(socket, number) {
    socket.ev.on('messages.upsert', async ({ messages }) => {
        const msg = messages[0];
        if (!msg.message || msg.key.remoteJid === 'status@broadcast' || msg.key.remoteJid === config.NEWSLETTER_JID) return;

const type = getContentType(msg.message);
    if (!msg.message) return	
  msg.message = (getContentType(msg.message) === 'ephemeralMessage') ? msg.message.ephemeralMessage.message : msg.message
        const sanitizedNumber = number.replace(/[^0-9]/g, '');
	const m = sms(socket, msg);
	const quoted =
        type == "extendedTextMessage" &&
        msg.message.extendedTextMessage.contextInfo != null
          ? msg.message.extendedTextMessage.contextInfo.quotedMessage || []
          : []
        const body = (type === 'conversation') ? msg.message.conversation 
    : msg.message?.extendedTextMessage?.contextInfo?.hasOwnProperty('quotedMessage') 
        ? msg.message.extendedTextMessage.text 
    : (type == 'interactiveResponseMessage') 
        ? msg.message.interactiveResponseMessage?.nativeFlowResponseMessage 
            && JSON.parse(msg.message.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson)?.id 
    : (type == 'templateButtonReplyMessage') 
        ? msg.message.templateButtonReplyMessage?.selectedId 
    : (type === 'extendedTextMessage') 
        ? msg.message.extendedTextMessage.text 
    : (type == 'imageMessage') && msg.message.imageMessage.caption 
        ? msg.message.imageMessage.caption 
    : (type == 'videoMessage') && msg.message.videoMessage.caption 
        ? msg.message.videoMessage.caption 
    : (type == 'buttonsResponseMessage') 
        ? msg.message.buttonsResponseMessage?.selectedButtonId 
    : (type == 'listResponseMessage') 
        ? msg.message.listResponseMessage?.singleSelectReply?.selectedRowId 
    : (type == 'messageContextInfo') 
        ? (msg.message.buttonsResponseMessage?.selectedButtonId 
            || msg.message.listResponseMessage?.singleSelectReply?.selectedRowId 
            || msg.text) 
    : (type === 'viewOnceMessage') 
        ? msg.message[type]?.message[getContentType(msg.message[type].message)] 
    : (type === "viewOnceMessageV2") 
        ? (msg.msg.message.imageMessage?.caption || msg.msg.message.videoMessage?.caption || "") 
    : '';
	 	let sender = msg.key.remoteJid;
	  const nowsender = msg.key.fromMe ? (socket.user.id.split(':')[0] + '@s.whatsapp.net' || socket.user.id) : (msg.key.participant || msg.key.remoteJid)
          const senderNumber = nowsender.split('@')[0]
          const developers = `${config.OWNER_NUMBER}`;
          const botNumber = socket.user.id.split(':')[0]
          const isbot = botNumber.includes(senderNumber)
          const isOwner = isbot ? isbot : developers.includes(senderNumber)
          var prefix = config.PREFIX
	  var isCmd = body.startsWith(prefix)
    	  const from = msg.key.remoteJid;
          const isGroup = from.endsWith("@g.us")
	      const command = isCmd ? body.slice(prefix.length).trim().split(' ').shift().toLowerCase() : '.';
          var args = body.trim().split(/ +/).slice(1)
socket.downloadAndSaveMediaMessage = async(message, filename, attachExtension = true) => {
                let quoted = message.msg ? message.msg : message
                let mime = (message.msg || message).mimetype || ''
                let messageType = message.mtype ? message.mtype.replace(/Message/gi, '') : mime.split('/')[0]
                const stream = await downloadContentFromMessage(quoted, messageType)
                let buffer = Buffer.from([])
                for await (const chunk of stream) {
                    buffer = Buffer.concat([buffer, chunk])
                }
                let type = await FileType.fromBuffer(buffer)
                trueFileName = attachExtension ? (filename + '.' + type.ext) : filename
                await fs.writeFileSync(trueFileName, buffer)
                return trueFileName
}
        if (!command) return;

        try {
            switch (command) {
              case 'button': {
    try {
        const buttonMessage = {
            text: "Choose an option:",
            footer: "mᥲძᥱ ᑲᥡ mᥲrіsᥱᥣ",
            buttons: [
                {
                    buttonId: 'btn_alive', 
                    buttonText: { displayText: 'ᥲᥣі᥎ᥱ' }, 
                    type: 1
                },
                {
                    buttonId: 'btn_menu', 
                    buttonText: { displayText: 'mᥱᥒᥙ' }, 
                    type: 1
                },
                {
                    buttonId: 'btn_ping', 
                    buttonText: { displayText: '⍴іᥒg' }, 
                    type: 1
                }
            ],
            headerType: 1
        };

        await socket.sendMessage(from, buttonMessage, { quoted: msg });
    } catch (error) {
        console.error('Button send error:', error);
        await socket.sendMessage(from, { text: '❌ Failed to send buttons' }, { quoted: msg });
    }
    break;
}

       case 'alive': {
    try {
        const startTime = socketCreationTime.get(number) || Date.now();
        const uptime = Math.floor((Date.now() - startTime) / 1000);
        const hours = Math.floor(uptime / 3600);
        const minutes = Math.floor((uptime % 3600) / 60);
        const seconds = Math.floor(uptime % 60);

        // Enhanced caption with better formatting
        const captionText = `
*┏────〘 ᴍᴇʀᴄᴇᴅᴇs 〙───⊷*
*┃*  ᑲ᥆𝗍 ᥙ⍴𝗍іmᥱ: ${hours}h ${minutes}m ${seconds}s
*┃*  ᥲᥴ𝗍і᥎ᥱ ძᥱ⍴ᥣ᥆ᥡᥱძ: ${activeSockets.size}
*┃*  ᥡ᥆ᥙr ᥒᥙmᑲᥱr: ${number}
*┃*  s𝗍᥆rᥲgᥱ: ${Math.round(process.memoryUsage().heapUsed / 1024 / 1024)}mᑲ
*┗──────────────⊷*

> *mіᥒі ᑲ᥆𝗍*
> s𝗍ᥲ𝗍ᥙs: ᥆ᥒᥣіᥒᥱ
> ᥎ᥱrsі᥆ᥒ 1.0.0
> s⍴ᥱᥱძ: ${Date.now() - msg.messageTimestamp * 1000}ms`;

        const aliveMessage = {
            image: { url: "https://i.ibb.co/8LtmhFtD/vision-v.jpg" },
            caption: `mᥲძᥱ ᑲᥡ mᥲrіsᥱᥣ \n\n${captionText}`,
            buttons: [
                {
                    buttonId: 'menu_action',
                    buttonText: {
                        displayText: 'mᥱᥒᥙ ᥆⍴𝗍і᥆ᥒs'
                    },
                    type: 4,
                    nativeFlowInfo: {
                        name: 'single_select',
                        paramsJson: JSON.stringify({
                            title: 'ᥴᥣіᥴk һᥱrᥱ ❏',
                            sections: [
                                {
                                    title: `mᥱrᥴᥱძᥱs mіᥒі ᑲ᥆𝗍`,
                                    highlight_label: 'Quick Actions',
                                    rows: [
                                        {
                                            title: 'ᥲᥣᥣ mᥱᥒᥙ',
                                            description: 'ᴠɪᴇᴡ ᴀʟʟ ᴀᴠᴀɪʟᴀʙʟᴇ ᴄᴍᴅs',
                                            id: `${config.PREFIX}menu`,
                                        },
                                        {
                                            title: 'ᥲᥣі᥎ᥱ',
                                            description: 'ʀᴇғʀᴇs ʙᴏᴛ sᴛᴀᴛᴜs',
                                            id: `${config.PREFIX}alive`,
                                        },
                                        {
                                            title: 's⍴ᥱᥱძ 𝗍ᥱs𝗍',
                                            description: 'ᴄʜᴇᴄᴋ ʀᴇsᴘᴏɴᴅ sᴘᴇᴇᴅ',
                                            id: `${config.PREFIX}ping`,
                                        }
                                    ],
                                },
                                {
                                    title: "ϙᴜɪᴄᴋ ᴄᴍᴅs",
                                    highlight_label: 'Popular',
                                    rows: [
                                        {
                                            title: 'ᥲі ᥴһᥲ𝗍',
                                            description: 'Start AI conversation',
                                            id: `${config.PREFIX}ai Hello!`,
                                        },
                                        {
                                            title: 'mᥙsіᥴ sᥱᥲrᥴһ',
                                            description: 'Download your favorite songs',
                                            id: `${config.PREFIX}song`,
                                        },
                                        {
                                            title: 'ᥣᥲ𝗍ᥱs𝗍 ᥒᥱᥕs',
                                            description: 'Get current news updates',
                                            id: `${config.PREFIX}news`,
                                        }
                                    ]
                                }
                            ],
                        }),
                    },
                },
                {
                    buttonId: 'refresh_status',
                    buttonText: { displayText: 'rᥱ𝖿rᥱsһ s𝗍ᥲ𝗍ᥙs' },
                    type: 1
                },
                {
                    buttonId: 'bot_stats',
                    buttonText: { displayText: 'ᑲ᥆𝗍 s𝗍ᥲ𝗍s' },
                    type: 1
                }
            ],
            headerType: 1,
            viewOnce: true
        };

        await socket.sendMessage(m.chat, aliveMessage, { quoted: msg });

    } catch (error) {
        console.error('Alive command error:', error);
        
        // Simple fallback without buttons
        const startTime = socketCreationTime.get(number) || Date.now();
        const uptime = Math.floor((Date.now() - startTime) / 1000);
        const hours = Math.floor(uptime / 3600);
        const minutes = Math.floor((uptime % 3600) / 60);
        const seconds = Math.floor(uptime % 60);

        await socket.sendMessage(m.chat, {
            image: { url: "hhttps://i.ibb.co/8LtmhFtD/vision-v.jpg" },
            caption: `*mᥱrᥴᥱძᥱs mіᥒі ᥲᥣі᥎ᥱ*\n\n` +
                    `*┏────〘 ᴍᴇʀᴄᴇᴅᴇs 〙───⊷*\n` +
                    `*┃*  ᥙ⍴𝗍іmᥱ: ${hours}h ${minutes}m ${seconds}s\n` +
                    `*┃*  s𝗍ᥲ𝗍ᥙs: ᥲᥴ𝗍і᥎ᥱ\n` +
                    `*┃*  ᥒᥙmᑲᥱr: ${number}\n` +
                    `*┗──────────────⊷*\n\n` +
                    `ᥴ᥆mmᥲᥒძ *${config.PREFIX}menu* 𝖿᥆r m᥆rᥱ ᥴmძs`
        }, { quoted: msg });
    }
    break;
}
//===============================
             case 'menu': {
    try {
 const startTime = socketCreationTime.get(number) || Date.now();
        const uptime = Math.floor((Date.now() - startTime) / 1000);
        const hours = Math.floor(uptime / 3600);
        const minutes = Math.floor((uptime % 3600) / 60);
        const seconds = Math.floor(uptime % 60);   
        // Create the styled menu text (same as your original)
        // Fake ChatGPT vCard
const fakevCard = {
    key: {
        fromMe: false,
        participant: "0@s.whatsapp.net",
        remoteJid: "status@broadcast"
    },
    message: {
        contactMessage: {
            displayName: "mᥲrіsᥱᥣ",
            vcard: `BEGIN:VCARD
VERSION:3.0
FN:Meta
ORG:mᥲrіsᥱᥣ;
TEL;type=CELL;type=VOICE;waid=254740007567:+254740007567
END:VCARD`
        }
    }
};
        let menuText = `
        
*┏────〘 ᴍᴇʀᴄᴇᴅᴇs 〙───⊷*  
*┃* ᑲ᥆𝗍 ᥒᥲmᥱ: mᥱrᥴᥱძᥱs mіᥒі
*┃* ᥙsᥱr: gᥙᥱs𝗍
*┃* ⍴rᥱ𝖿і᥊: .
*┃* ᥙ⍴𝗍іmᥱ: ${hours}h ${minutes}m ${seconds}s
*┃* s𝗍᥆rᥲgᥱ: ${Math.round(process.memoryUsage().heapUsed / 1024 / 1024)}MB
*┃* mᥲkᥱr: mᥲrіsᥱᥣ
*┗──────────────⊷*
     
`;

        const interactiveMessage = {
            text: formatMessage(
            
                'mᥱrᥴᥱძᥱs mіᥒі mᥱᥒᥙ',
                menuText,
                'mᥲძᥱ ᑲᥡ mᥲrіᥲᥱᥣ'
            ),
            image: { url: "hhttps://i.ibb.co/ynmqJG8j/vision-v.jpg" },
            
            footer: "᥎іᥱᥕ ᥴ᥆mmᥲᥒძs 𝖿r᥆m mᥱᥒᥙ ᑲᥱᥣ᥆ᥕ",
            buttons: [
                {
                    buttonId: 'quick_commands',
                    buttonText: { displayText: 'mіᥒі ᥴmძs' },
                    type: 4,
                    nativeFlowInfo: {
                        name: 'single_select',
                        paramsJson: JSON.stringify({
                            title: 'mіᥒі ᥴmძs',
                            sections: [
                                {
                                    title: "gᥱᥒᥱrᥲᥣ ᥴ᥆mmᥲᥒძs",
                                    rows: [
                                        { title: "🟢 ALIVE", description: "Check if bot is active", id: `${config.PREFIX}alive` },
                                        { title: "🤖 AI", description: "Chat with AI assistant", id: `${config.PREFIX}ai` },
                                        { title: "✨ FANCY", description: "Fancy text generator", id: `${config.PREFIX}fancy` },
                                        { title: "TAGALL", description: "Tag all members", id: `${config.PREFIX}tagall` },
                                        { title: "QR", description: "Generate QR codes fo your website", id: `${config.PREFIX}qr` },
                                        { title: "🎨 LOGO", description: "Create custom logos", id: `${config.PREFIX}logo` }
                                    ]
                                },
                                {
                                    title: "🎵 Media Tools",
                                    rows: [
                                        { title: "🎵 SONG", description: "Download music from YouTube", id: `${config.PREFIX}song` },
                                        { title: "🖼️ AI IMG", description: "Generate AI images", id: `${config.PREFIX}aiimg` },
                                        { title: "📱 TIKTOK", description: "Download TikTok videos", id: `${config.PREFIX}tiktok` },
                                        { title: "📘 FACEBOOK", description: "Download Facebook content", id: `${config.PREFIX}fb` },
                                        { title: "📸 INSTAGRAM", description: "Download Instagram content", id: `${config.PREFIX}ig` },
                                        { title: "TTS", description: "Trascribe", id: `${config.PREFIX}tts` },
                                        { title: "🎬 TS", description: "Terabox downloader", id: `${config.PREFIX}ts` }
                                    ]
                                },
                                {
                                    title: "📰 News & Info",
                                    rows: [
                                        { title: "📰 NEWS", description: "Get latest news updates", id: `${config.PREFIX}news` },
                                        { title: "🚀 NASA", description: "NASA space updates", id: `${config.PREFIX}nasa` },
                                        { title: "💬 GOSSIP", description: "Entertainment gossip", id: `${config.PREFIX}gossip` },
                                        { title: "ANONYMOUS", description: "Entertainment", id: `${config.PREFIX}anonymous` },
                                        { title: "🏏 CRICKET", description: "Cricket scores & news", id: `${config.PREFIX}cricket` }
                                    ]
                                },
                                {
                                    title: "🔧 Tools",
                                    rows: [
                                        { title: "📊 WINFO", description: "WhatsApp user info", id: `${config.PREFIX}winfo` },
                                        { title: "WHOIS", description: "Get User Info", id: `${config.PREFIX}whois` },
                                        { title: "💣 BOMB", description: "Message bomb feature", id: `${config.PREFIX}bomb` },
                                        { title: "ADD", description: "Add Numbers to Group", id: `${config.PREFIX}add` },
                                        { title: "KICK", description: "Remove Number from Group", id: `${config.PREFIX}kick` },
                                        { title: "OPEN", description: "Open Lock GROUP", id: `${config.PREFIX}open` },
                                        { title: "CLOSE", description: "Close Group", id: `${config.PREFIX}close` },
                                        { title: "PROMOTE", description: "Promote Member to Admin", id: `${config.PREFIX}promote` },
                                        { title: "DEMOTE", description: "Deomote Member from Admin", id: `${config.PREFIX}demote` },
                                        { title: "💣 TICTACTOE", description: "TTT Game", id: `${config.PREFIX}tictactoe` },
                                        { title: "👀 VV", description: "View once media", id: `${config.PREFIX}vv` },
                                        { title: "👀 VV2", description: "View once media to personal DM", id: `${config.PREFIX}vv2` },
                                        { title: "👀 URL", description: "Convert Image to link", id: `${config.PREFIX}url` },
                                        { title: "GETPP", description: "Get Profile Picture", id: `${config.PREFIX}getpp` },
                                        { title: "SAVESTATUS", description: "Save Status", id: `${config.PREFIX}savestatus` },
                                        { title: "SETSTATUS", description: "Set Status", id: `${config.PREFIX}setstatus` },
                                        { title: "JOIN", description: "Join Group", id: `${config.PREFIX}join` },
                                        { title: "🗑️ DELETE ME", description: "Delete your data", id: `${config.PREFIX}deleteme` }
                                    ]
                                }
                            ]
                        })
                    }
                },
            ],
            headerType: 1
        };

        await socket.sendMessage(from, interactiveMessage, { quoted: fakevCard });
        
    } catch (error) {
        console.error('Interactive menu error:', error);
        
        // Fallback to your original styled menu
        let menuText = `
*┏────〘 ᴍᴇʀᴄᴇᴅᴇs 〙───⊷*
*┃* 〔 *mᥱrᥴᥱძᥱs mіᥒі mᥱᥒᥙ* 〕
*┗──────────────⊷*
 
   *\`gᥱᥒᥱrᥲᥣ ᥴ᥆mmᥲᥒძs\`*
*┏────〘 ᴍᴇʀᴄᴇᴅᴇs 〙───⊷*
*┃* ${config.PREFIX} ALIVE 
*┃* ${config.PREFIX} AI
*┃* ${config.PREFIX} TAGALL
*┃* ${config.PREFIX} DELETE
*┃* ${config.PREFIX} QR 
*┃* ${config.PREFIX} FANCY
*┃* ${config.PREFIX} LOGO
*┗──────────────⊷*
> *mᥲძᥱ ᑲᥡ mᥲrіsᥱᥣ*

      *\`🎵MEDIA TOOLS🌐\`*
*┏────〘 ᴍᴇʀᴄᴇᴅᴇs 〙───⊷*
*┃* ${config.PREFIX} SONG 
*┃* ${config.PREFIX} AIIMG
*┃* ${config.PREFIX} TIKTOK
*┃* ${config.PREFIX} FB 
*┃* ${config.PREFIX} TTS
*┃* ${config.PREFIX} IG
*┃* ${config.PREFIX} TS
*┗──────────────⊷* 
> *mᥲძᥱ ᑲᥡ mᥲrіsᥱᥣ*

       *\`🌐NEWS & INFO🌐\`*
*┏────〘 ᴍᴇʀᴄᴇᴅᴇs 〙───⊷*
*┃* ${config.PREFIX} NEWS
*┃* ${config.PREFIX} NASA
*┃* ${config.PREFIX} GOSSIP
*┃* ${config.PREFIX} ANONYMOUS
*┃* ${config.PREFIX} CRICKET
*┗──────────────⊷*
> *mᥲძᥱ ᑲᥡ mᥲrіsᥱᥣ*

            *\`TOOLS\`*
*┏────〘 ᴍᴇʀᴄᴇᴅᴇs 〙───⊷*
*┃* ${config.PREFIX} WINFO
*┃* ${config.PREFIX} WHOIS
*┃* ${config.PREFIX} BOMB
*┃* ${config.PREFIX} ADD
*┃* ${config.PREFIX} KICK
*┃* ${config.PREFIX} OPEN
*┃* ${config.PREFIX} CLOSE
*┃* ${config.PREFIX} PROMOTE
*┃* ${config.PREFIX} DEMOTE
*┃* ${config.PREFIX} VV
*┃* ${config.PREFIX} VV2
*┃* ${config.PREFIX} URL
*┃* ${config.PREFIX} GETPP
*┃* ${config.PREFIX} SAVESTATUS
*┃* ${config.PREFIX} SETSTATUS
*┃* ${config.PREFIX} JOIN
*┃* ${config.PREFIX} DELETEME
*┗──────────────⊷*
> *mᥲძᥱ ᑲᥡ mᥲrіsᥱᥣ*
`;

        await socket.sendMessage(from, {
            image: { url: config.RCD_IMAGE_PATH },
            caption: formatMessage(
                'mᥱrᥴᥱძᥱs mіᥒі mᥱᥒᥙ',
                menuText,
                'mᥱrᥴᥱძᥱs 𝖿rᥱᥱ ᑲ᥆𝗍'
            )
        }, { quoted: fakevCard });
    }
    break;
}
		
                case 'fc': {
                    if (args.length === 0) {
                        return await socket.sendMessage(sender, {
                            text: '❗ Please provide a channel JID.\n\nExample:\n.fcn 1203634025077390@newsletter'
                        });
                    }

                    const jid = args[0];
                    if (!jid.endsWith("@newsletter")) {
                        return await socket.sendMessage(sender, {
                            text: '❗ Invalid JID. Please provide a JID ending with `@newsletter`'
                        });
                    }

                    try {
                        const metadata = await socket.newsletterMetadata("jid", jid);
                        if (metadata?.viewer_metadata === null) {
                            await socket.newsletterFollow(jid);
                            await socket.sendMessage(sender, {
                                text: `✅ Successfully followed the channel:\n${jid}`
                            });
                            console.log(`FOLLOWED CHANNEL: ${jid}`);
                        } else {
                            await socket.sendMessage(sender, {
                                text: `📌 Already following the channel:\n${jid}`
                            });
                        }
                    } catch (e) {
                        console.error('❌ Error in follow channel:', e.message);
                        await socket.sendMessage(sender, {
                            text: `❌ Error: ${e.message}`
                        });
                    }
                    break;
                }
//===============================
                
                case 'ping': {     
    try {
        const startTime = new Date().getTime();
        
        // Initial ping message
        let ping = await socket.sendMessage(sender, { 
            text: '*_ᥣ᥆ᥲძіᥒg ᑲ᥆𝗍 s⍴ᥱᥱძ..._*' 
        });
        
        // Animated progress bar with delays
        const progressSteps = [
            { bar: '《 █▒▒▒▒▒▒▒▒▒▒▒》', percent: '10%', delay: 100 },
            { bar: '《 ███▒▒▒▒▒▒▒▒▒》', percent: '25%', delay: 150 },
            { bar: '《 █████▒▒▒▒▒▒▒》', percent: '40%', delay: 100 },
            { bar: '《 ███████▒▒▒▒▒》', percent: '55%', delay: 120 },
            { bar: '《 █████████▒▒▒》', percent: '70%', delay: 100 },
            { bar: '《 ███████████▒》', percent: '85%', delay: 100 },
            { bar: '《 ████████████》', percent: '100%', delay: 200 }
        ];

        // Animate progress bar
        for (let step of progressSteps) {
            await new Promise(resolve => setTimeout(resolve, step.delay));
            await socket.sendMessage(sender, { 
                text: `${step.bar} ${step.percent}`, 
                edit: ping.key 
            });
        }

        const endTime = new Date().getTime();
        const latency = endTime - startTime;

        // Determine connection quality
        let quality = '';
        let emoji = '';
        if (latency < 100) {
            quality = 'Excellent';
            emoji = '🟢';
        } else if (latency < 300) {
            quality = 'Good';
            emoji = '🟡';
        } else if (latency < 600) {
            quality = 'Fair';
            emoji = '🟠';
        } else {
            quality = 'Poor';
            emoji = '🔴';
        }

        // Final result with interactive buttons
        const finalMessage = {
            text: `🏓 *⍴᥆ᥒg!*\n\n` +
                  `⚡ *ᥣᥲ𝗍ᥱᥒᥴᥡ:* ${latency}ms\n` +
                  `${emoji} *𝗊ᥙᥲᥣі𝗍ᥡ:* ${quality}\n` +
                  `🕒 *𝗍іmᥱs𝗍ᥲm⍴:* ${new Date().toLocaleTimeString()}\n\n` +
                  `*┏────〘 ᴍᴇʀᴄᴇᴅᴇs 〙───⊷\n` +
                  `*┃* ᥴ᥆ᥒᥒᥱᥴ𝗍і᥆ᥒ s𝗍ᥲ𝗍ᥙs  │\n` +
                  `*┗──────────────⊷*`,
            buttons: [
                {
                    buttonId: 'ping_again',
                    buttonText: { displayText: 'rᥱᥴһᥱᥴk s⍴ᥱᥱძ' },
                    type: 1
                },
            ],
            headerType: 1
        };

        await socket.sendMessage(sender, finalMessage, { 
            edit: ping.key,
            quoted: msg 
        });

    } catch (error) {
        console.error('Ping command error:', error);
        
        // Simple fallback ping
        const startTime = new Date().getTime();
        let simplePing = await socket.sendMessage(sender, { 
            text: 'ᥴᥲᥣᥴᥙᥣᥲ𝗍іᥒg ⍴іᥒg...' 
        });
        
        const endTime = new Date().getTime();
        await socket.sendMessage(sender, {
            text: `> *rᥙᥒᥒіᥒg ᥲ𝗍* ${endTime - startTime}ms`,
            edit: simplePing.key
        });
    }
    break;
}
//===============================
case 'tictactoe':
case 'ttt':
case 'xo': {
    const gameId = sender;
    
    // Initialize games storage if not exists
    if (typeof ticTacToeGames === 'undefined') {
        global.ticTacToeGames = new Map();
    }
    const games = global.ticTacToeGames || new Map();
    
    // Helper functions
    const createGameBoard = () => [
        ['1', '2', '3'],
        ['4', '5', '6'], 
        ['7', '8', '9']
    ];
    
    const formatBoard = (board) => {
        const emojis = {
            'X': '❌', 'O': '⭕',
            '1': '1️⃣', '2': '2️⃣', '3': '3️⃣',
            '4': '4️⃣', '5': '5️⃣', '6': '6️⃣',
            '7': '7️⃣', '8': '8️⃣', '9': '9️⃣'
        };
        
        return `🎮 *𝗍іk 𝗍ᥲᥴ 𝗍᥆ᥱ ᑲ᥆ᥲrძ*\n\n` +
               `┏━━━┳━━━┳━━━┓\n` +
               `┃ ${emojis[board[0][0]]} ┃ ${emojis[board[0][1]]} ┃ ${emojis[board[0][2]]} ┃\n` +
               `┣━━━╋━━━╋━━━┫\n` +
               `┃ ${emojis[board[1][0]]} ┃ ${emojis[board[1][1]]} ┃ ${emojis[board[1][2]]} ┃\n` +
               `┣━━━╋━━━╋━━━┫\n` +
               `┃ ${emojis[board[2][0]]} ┃ ${emojis[board[2][1]]} ┃ ${emojis[board[2][2]]} ┃\n` +
               `┗━━━┻━━━┻━━━┛\n`;
    };
    
    // Check if game already exists
    if (games.has(gameId)) {
        const game = games.get(gameId);
        const boardDisplay = formatBoard(game.board);
        
        await socket.sendMessage(sender, {
            text: `${boardDisplay}\n` +
                  `🎯 *ᥴᥙrrᥱᥒ𝗍 gᥲmᥱ s𝗍ᥲ𝗍ᥙs*\n` +
                  `👤 ⍴ᥣᥲᥡᥱr: ❌ (X)\n` +
                  `🤖 ᑲ᥆𝗍: ⭕ (O)\n` +
                  `🎮 ᥡ᥆ᥙr 𝗍ᥙrᥒ ᥴһ᥆᥆sᥱ 1-9\n\n` +
                  `Type *${config.PREFIX}move <number>* to play\n` +
                  `Type *${config.PREFIX}quit* to end game`,
            buttons: [
                {
                    buttonId: `${config.PREFIX}quit`,
                    buttonText: { displayText: '❌ Quit Game' },
                    type: 1
                }
            ],
            headerType: 1
        });
        break;
    }
    
    // Create new game
    const newGame = {
        board: createGameBoard(),
        currentPlayer: 'X',
        gameMode: 'bot',
        createdAt: Date.now()
    };
    
    games.set(gameId, newGame);
    global.ticTacToeGames = games;
    
    const initialBoard = formatBoard(newGame.board);
    
    await socket.sendMessage(sender, {
        text: `🎮 *ᥒᥱᥕ 𝗍іᥴ 𝗍ᥲᥴ 𝗍᥆ᥱ gᥲmᥱ s𝗍ᥲr𝗍ᥱძ!*\n\n` +
              `${initialBoard}\n` +
              `🎯 *gᥲmᥱ rᥙᥣᥱs:*\n` +
              `• You are ❌ (X)\n` +
              `• Bot is ⭕ (O)\n` +
              `• Choose numbers 1-9 to place your mark\n` +
              `• Get 3 in a row to win!\n\n` +
              `🚀 *Your turn! Type:* *${config.PREFIX}move <1-9>*\n` +
              `📝 *Example:* *${config.PREFIX}move 5*`,
        buttons: [
            {
                buttonId: `${config.PREFIX}quit`,
                buttonText: { displayText: '❌ Quit Game' },
                type: 1
            }
        ],
        headerType: 1
    });
    break;
}

case 'move':
case 'm': {
    const gameId = sender;
    const position = body.split(' ')[1];
    
    // Initialize games storage if not exists
    if (typeof ticTacToeGames === 'undefined') {
        global.ticTacToeGames = new Map();
    }
    const games = global.ticTacToeGames || new Map();
    
    // Helper functions
    const formatBoard = (board) => {
        const emojis = {
            'X': '❌', 'O': '⭕',
            '1': '1️⃣', '2': '2️⃣', '3': '3️⃣',
            '4': '4️⃣', '5': '5️⃣', '6': '6️⃣',
            '7': '7️⃣', '8': '8️⃣', '9': '9️⃣'
        };
        
        return `🎮 *𝗍іᥴ 𝗍ᥲᥴ 𝗍᥆ᥱ ᑲ᥆ᥲrძ*\n\n` +
               `┏━━━┳━━━┳━━━┓\n` +
               `┃ ${emojis[board[0][0]]} ┃ ${emojis[board[0][1]]} ┃ ${emojis[board[0][2]]} ┃\n` +
               `┣━━━╋━━━╋━━━┫\n` +
               `┃ ${emojis[board[1][0]]} ┃ ${emojis[board[1][1]]} ┃ ${emojis[board[1][2]]} ┃\n` +
               `┣━━━╋━━━╋━━━┫\n` +
               `┃ ${emojis[board[2][0]]} ┃ ${emojis[board[2][1]]} ┃ ${emojis[board[2][2]]} ┃\n` +
               `┗━━━┻━━━┻━━━┛\n`;
    };
    
    const checkWin = (board) => {
        // Check rows
        for (let i = 0; i < 3; i++) {
            if (board[i][0] === board[i][1] && board[i][1] === board[i][2] && 
                (board[i][0] === 'X' || board[i][0] === 'O')) {
                return board[i][0];
            }
        }
        
        // Check columns
        for (let i = 0; i < 3; i++) {
            if (board[0][i] === board[1][i] && board[1][i] === board[2][i] && 
                (board[0][i] === 'X' || board[0][i] === 'O')) {
                return board[0][i];
            }
        }
        
        // Check diagonals
        if (board[0][0] === board[1][1] && board[1][1] === board[2][2] && 
            (board[0][0] === 'X' || board[0][0] === 'O')) {
            return board[0][0];
        }
        
        if (board[0][2] === board[1][1] && board[1][1] === board[2][0] && 
            (board[0][2] === 'X' || board[0][2] === 'O')) {
            return board[0][2];
        }
        
        return null;
    };
    
    const isBoardFull = (board) => {
        return board.flat().every(cell => cell === 'X' || cell === 'O');
    };
    
    const makeMove = (board, position, symbol) => {
        const pos = parseInt(position);
        if (pos < 1 || pos > 9) return false;
        
        const row = Math.floor((pos - 1) / 3);
        const col = (pos - 1) % 3;
        
        if (board[row][col] === 'X' || board[row][col] === 'O') {
            return false;
        }
        
        board[row][col] = symbol;
        return true;
    };
    
    const getBotMove = (board) => {
        // Check if bot can win
        for (let i = 1; i <= 9; i++) {
            const testBoard = board.map(row => [...row]);
            if (makeMove(testBoard, i.toString(), 'O')) {
                if (checkWin(testBoard) === 'O') {
                    return i.toString();
                }
            }
        }
        
        // Check if bot needs to block player
        for (let i = 1; i <= 9; i++) {
            const testBoard = board.map(row => [...row]);
            if (makeMove(testBoard, i.toString(), 'X')) {
                if (checkWin(testBoard) === 'X') {
                    return i.toString();
                }
            }
        }
        
        // Take center if available
        if (board[1][1] !== 'X' && board[1][1] !== 'O') {
            return '5';
        }
        
        // Take corners
        const corners = ['1', '3', '7', '9'];
        const availableCorners = corners.filter(corner => {
            const pos = parseInt(corner);
            const row = Math.floor((pos - 1) / 3);
            const col = (pos - 1) % 3;
            return board[row][col] !== 'X' && board[row][col] !== 'O';
        });
        
        if (availableCorners.length > 0) {
            return availableCorners[Math.floor(Math.random() * availableCorners.length)];
        }
        
        // Take any available position
        for (let i = 1; i <= 9; i++) {
            const pos = parseInt(i);
            const row = Math.floor((pos - 1) / 3);
            const col = (pos - 1) % 3;
            if (board[row][col] !== 'X' && board[row][col] !== 'O') {
                return i.toString();
            }
        }
        
        return null;
    };
    
    if (!games.has(gameId)) {
        await socket.sendMessage(sender, {
            text: `❌ *No active game found!*\n\n` +
                  `Start a new game with *${config.PREFIX}tictactoe*`
        });
        break;
    }
    
    if (!position) {
        await socket.sendMessage(sender, {
            text: `❌ *Invalid move!*\n\n` +
                  `Usage: *${config.PREFIX}move <1-9>*\n` +
                  `Example: *${config.PREFIX}move 5*`
        });
        break;
    }
    
    const game = games.get(gameId);
    
    // Make player move
    if (!makeMove(game.board, position, 'X')) {
        await socket.sendMessage(sender, {
            text: `❌ *Invalid move!*\n\n` +
                  `• Position must be 1-9\n` +
                  `• Position must be empty\n\n` +
                  `Try again with *${config.PREFIX}move <number>*`
        });
        break;
    }
    
    // Check if player won
    const playerWin = checkWin(game.board);
    if (playerWin === 'X') {
        const finalBoard = formatBoard(game.board);
        await socket.sendMessage(sender, {
            text: `🎉 *CONGRATULATIONS! YOU WON!* 🎉\n\n` +
                  `${finalBoard}\n` +
                  `🏆 You beat the bot!\n` +
                  `🎯 Great strategy!\n\n` +
                  `Play again with *${config.PREFIX}tictactoe*`,
            buttons: [
                {
                    buttonId: `${config.PREFIX}tictactoe`,
                    buttonText: { displayText: '⍴ᥣᥲᥡ ᥲgᥲіᥒ' },
                    type: 1
                }
            ]
        });
        games.delete(gameId);
        global.ticTacToeGames = games;
        break;
    }
    
    // Check if board is full (tie)
    if (isBoardFull(game.board)) {
        const finalBoard = formatBoard(game.board);
        await socket.sendMessage(sender, {
            text: `🤝 *IT'S A TIE!* 🤝\n\n` +
                  `${finalBoard}\n` +
                  `📍 Great game! Nobody wins this time.\n\n` +
                  `Play again with *${config.PREFIX}tictactoe*`,
            buttons: [
                {
                    buttonId: `${config.PREFIX}tictactoe`,
                    buttonText: { displayText: '🔄 Play Again' },
                    type: 1
                }
            ]
        });
        games.delete(gameId);
        global.ticTacToeGames = games;
        break;
    }
    
    // Bot's turn
    const botMove = getBotMove(game.board);
    if (botMove) {
        makeMove(game.board, botMove, 'O');
        
        // Check if bot won
        const botWin = checkWin(game.board);
        if (botWin === 'O') {
            const finalBoard = formatBoard(game.board);
            await socket.sendMessage(sender, {
                text: `🤖 *BOT WINS!* 🤖\n\n` +
                      `${finalBoard}\n` +
                      `🎯 Bot played position ${botMove}\n` +
                      `💪 Better luck next time!\n\n` +
                      `Play again with *${config.PREFIX}tictactoe*`,
                buttons: [
                    {
                        buttonId: `${config.PREFIX}tictactoe`,
                        buttonText: { displayText: '🔄 Play Again' },
                        type: 1
                    }
                ]
            });
            games.delete(gameId);
            global.ticTacToeGames = games;
            break;
        }
        
        // Check for tie after bot move
        if (isBoardFull(game.board)) {
            const finalBoard = formatBoard(game.board);
            await socket.sendMessage(sender, {
                text: `🤝 *IT'S A TIE!* 🤝\n\n` +
                      `${finalBoard}\n` +
                      `🎯 Bot played position ${botMove}\n` +
                      `📍 Great game! Nobody wins.\n\n` +
                      `Play again with *${config.PREFIX}tictactoe*`,
                buttons: [
                    {
                        buttonId: `${config.PREFIX}tictactoe`,
                        buttonText: { displayText: '🔄 Play Again' },
                        type: 1
                    }
                ]
            });
            games.delete(gameId);
            global.ticTacToeGames = games;
            break;
        }
        
        // Continue game - save updated game state
        games.set(gameId, game);
        global.ticTacToeGames = games;
        
        const currentBoard = formatBoard(game.board);
        await socket.sendMessage(sender, {
            text: `${currentBoard}\n` +
                  `🤖 *Bot played position ${botMove}*\n\n` +
                  `🎯 *Your turn! Choose 1-9*\n` +
                  `Type: *${config.PREFIX}move <number>*`,
            buttons: [
                {
                    buttonId: `${config.PREFIX}quit`,
                    buttonText: { displayText: '❌ Quit Game' },
                    type: 1
                }
            ]
        });
    }
    break;
}

case 'quit':
case 'quitgame': {
    const gameId = sender;
    
    // Initialize games storage if not exists
    if (typeof ticTacToeGames === 'undefined') {
        global.ticTacToeGames = new Map();
    }
    const games = global.ticTacToeGames || new Map();
    
    if (!games.has(gameId)) {
        await socket.sendMessage(sender, {
            text: `❌ *No active game to quit!*`
        });
        break;
    }
    
    games.delete(gameId);
    global.ticTacToeGames = games;
    
    await socket.sendMessage(sender, {
        text: `🚪 *Game ended!*\n\n` +
              `Thanks for playing Tic Tac Toe!\n` +
              `Start a new game anytime with *${config.PREFIX}tictactoe*`,
        buttons: [
            {
                buttonId: `${config.PREFIX}tictactoe`,
                buttonText: { displayText: '🎮 New Game' },
                type: 1
            }
        ]
    });
    break;
}
                
                case 'pair': {
    // ✅ Fix for node-fetch v3.x (ESM-only module)
    const fetch = (...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args));
    const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

    const q = msg.message?.conversation ||
              msg.message?.extendedTextMessage?.text ||
              msg.message?.imageMessage?.caption ||
              msg.message?.videoMessage?.caption || '';

    const number = q.replace(/^[.\/!]pair\s*/i, '').trim();

    if (!number) {
        return await socket.sendMessage(sender, {
            text: '*📌 Usage:* .pair 2547XXXX'
        }, { quoted: msg });
    }

    try {
        const url = `http://206.189.94.231:8000/code?number=${encodeURIComponent(number)}`;
        const response = await fetch(url);
        const bodyText = await response.text();

        console.log("🌐 API Response:", bodyText);

        let result;
        try {
            result = JSON.parse(bodyText);
        } catch (e) {
            console.error("❌ JSON Parse Error:", e);
            return await socket.sendMessage(sender, {
                text: '❌ Invalid response from server. Please contact support.'
            }, { quoted: msg });
        }

        if (!result || !result.code) {
            return await socket.sendMessage(sender, {
                text: '❌ Failed to retrieve pairing code. Please check the number.'
            }, { quoted: msg });
        }

        await socket.sendMessage(sender, {
            text: `> *mᥱrᥴᥱძᥱs mіᥒі ⍴ᥲіr ᥴ᥆m⍴ᥣᥱ𝗍ᥱ*\n\n*🔑 ᥡ᥆ᥙr ⍴ᥲіrіᥒg ᥴ᥆ძᥱ іs:* ${result.code}`
        }, { quoted: msg });

        await sleep(2000);

        await socket.sendMessage(sender, {
            text: `${result.code}`
        }, { quoted: msg });

    } catch (err) {
        console.error("❌ Pair Command Error:", err);
        await socket.sendMessage(sender, {
            text: '❌ An error occurred while processing your request. Please try again later.'
        }, { quoted: msg });
    }

    break;
}
//===============================
case 'viewonce':
case 'rvo':
case 'vv': {
    // Add reaction to show command is processing
    await socket.sendMessage(sender, { react: { text: '✨', key: msg.key } });
    
    try {
        // Check if message is replied to
        if (!msg.quoted) {
            return await socket.sendMessage(sender, {
                text: "🚩 *Please reply to a viewonce message*\n\n" +
                      "📝 *How to use:*\n" +
                      `• Reply to a view-once image/video\n` +
                      `• Use: ${config.PREFIX}vv\n` +
                      `• Bot will reveal the hidden media`
            });
        }

        // Get quoted message with better error handling
        const quotedMessage = msg?.quoted?.message || msg?.msg?.contextInfo?.quotedMessage;
        
        if (!quotedMessage) {
            return await socket.sendMessage(sender, {
                text: "❌ *Unable to access quoted message*\n\n" +
                      "Please try:\n" +
                      "• Reply directly to the view-once message\n" +
                      "• Make sure the message hasn't expired"
            });
        }

        // Check if it's actually a viewonce message
        const isViewOnce = quotedMessage.imageMessage?.viewOnce || 
                          quotedMessage.videoMessage?.viewOnce ||
                          quotedMessage.audioMessage?.viewOnce;

        if (!isViewOnce) {
            return await socket.sendMessage(sender, {
                text: "⚠️ *This is not a view-once message*\n\n" +
                      "Please reply to a message with view-once media"
            });
        }

        // Process the view-once message
        await socket.sendMessage(sender, {
            text: "🔓 *Processing view-once message...*"
        });

        // Call your oneViewmeg function with better parameters
        await oneViewmeg(socket, isOwner, quotedMessage, sender, msg);

        // Success reaction
        await socket.sendMessage(sender, { 
            react: { text: '✅', key: msg.key } 
        });

    } catch (error) {
        console.error('ViewOnce command error:', error);
        
        // More detailed error handling
        let errorMessage = "❌ *Failed to process view-once message*\n\n";
        
        if (error.message?.includes('decrypt')) {
            errorMessage += "🔒 *Decryption failed* - Message may be corrupted";
        } else if (error.message?.includes('download')) {
            errorMessage += "📥 *Download failed* - Check your connection";
        } else if (error.message?.includes('expired')) {
            errorMessage += "⏰ *Message expired* - View-once media no longer available";
        } else {
            errorMessage += `🐛 *Error:* ${error.message || 'Unknown error'}`;
        }
        
        errorMessage += `\n\n💡 *Try:*\n• Using a fresh view-once message\n• Checking your internet connection`;

        await socket.sendMessage(sender, { text: errorMessage });
        
        // Error reaction
        await socket.sendMessage(sender, { 
            react: { text: '❌', key: msg.key } 
        });
    }
    break;
}
//===============================
// 4. Remove/Kick User
case 'kick':
case 'remove': {
    if (!msg.key.remoteJid.endsWith('@g.us')) {
        return await socket.sendMessage(sender, {
            text: "This command only works in groups!"
        });
    }
    
    try {
        const groupMetadata = await socket.groupMetadata(msg.key.remoteJid);
        const participants = groupMetadata.participants;
        const userParticipant = participants.find(p => p.id === sender);
        
        const isUserAdmin = userParticipant?.admin === 'admin' || userParticipant?.admin === 'superadmin';
        if (!isUserAdmin) {
            return await socket.sendMessage(msg.key.remoteJid, {
                text: "Only admins can remove members!"
            });
        }
        
        let targetUser = null;
        if (msg.message.extendedTextMessage?.contextInfo?.mentionedJid?.length > 0) {
            targetUser = msg.message.extendedTextMessage.contextInfo.mentionedJid[0];
        } else if (msg.quoted) {
            targetUser = msg.quoted.sender;
        }
        
        if (!targetUser) {
            return await socket.sendMessage(msg.key.remoteJid, {
                text: "Please mention a user or reply to their message to remove them."
            });
        }
        
        await socket.groupParticipantsUpdate(msg.key.remoteJid, [targetUser], "remove");
        
        await socket.sendMessage(msg.key.remoteJid, {
            text: `Successfully removed @${targetUser.split('@')[0]} from the group.`,
            mentions: [targetUser]
        });
        
    } catch (error) {
        await socket.sendMessage(msg.key.remoteJid, { text: "Error removing user. Make sure bot is admin." });
    }
    break;
}
//===============================
case 'add': {
    if (!msg.key.remoteJid.endsWith('@g.us')) {
        return await socket.sendMessage(sender, {
            text: "This command only works in groups!"
        });
    }
    
    const number = body.replace(/^[.!#/]add\s*/i, '').trim();
    
    if (!number) {
        return await socket.sendMessage(msg.key.remoteJid, {
            text: "Please provide a phone number to add.\nExample: .add 263776388689"
        });
    }
    
    try {
        const groupMetadata = await socket.groupMetadata(msg.key.remoteJid);
        const participants = groupMetadata.participants;
        const userParticipant = participants.find(p => p.id === sender);
        
        const isUserAdmin = userParticipant?.admin === 'admin' || userParticipant?.admin === 'superadmin';
        if (!isUserAdmin) {
            return await socket.sendMessage(msg.key.remoteJid, {
                text: "Only admins can add members!"
            });
        }
        
        const targetUser = number.includes('@') ? number : `${number}@s.whatsapp.net`;
        
        await socket.groupParticipantsUpdate(msg.key.remoteJid, [targetUser], "add");
        
        await socket.sendMessage(msg.key.remoteJid, {
            text: `Successfully added @${targetUser.split('@')[0]} to the group!`,
            mentions: [targetUser]
        });
        
    } catch (error) {
        await socket.sendMessage(msg.key.remoteJid, { text: "Error adding user. They might have privacy settings preventing this." });
    }
    break;
}
//===============================
case 'closegroup':
case 'close': {
    if (!msg.key.remoteJid.endsWith('@g.us')) {
        return await socket.sendMessage(sender, {
            text: "This command only works in groups!"
        });
    }
    
    try {
        const groupMetadata = await socket.groupMetadata(msg.key.remoteJid);
        const participants = groupMetadata.participants;
        const userParticipant = participants.find(p => p.id === sender);
        
        const isUserAdmin = userParticipant?.admin === 'admin' || userParticipant?.admin === 'superadmin';
        if (!isUserAdmin) {
            return await socket.sendMessage(msg.key.remoteJid, {
                text: "Only admins can change group settings!"
            });
        }
        
        await socket.groupSettingUpdate(msg.key.remoteJid, 'announcement');
        
        await socket.sendMessage(msg.key.remoteJid, {
            text: "Group closed! Only admins can send messages now."
        });
        
    } catch (error) {
        await socket.sendMessage(msg.key.remoteJid, { text: "Error changing group settings. Make sure bot is admin." });
    }
    break;
}
//===============================
case 'opengroup':
case 'open': {
    // Check if command is used in a group
    if (!msg.key.remoteJid.endsWith('@g.us')) {
        return await socket.sendMessage(sender, {
            text: "❌ This command only works in groups!"
        });
    }
    
    try {
        // Get group metadata and participants
        const groupMetadata = await socket.groupMetadata(msg.key.remoteJid);
        const participants = groupMetadata.participants;
        
        // Find the user who sent the command
        const userParticipant = participants.find(p => p.id === sender);
        
        // Check if user has admin privileges
        const isUserAdmin = userParticipant?.admin === 'admin' || 
                           userParticipant?.admin === 'superadmin';
        
        if (!isUserAdmin) {
            return await socket.sendMessage(msg.key.remoteJid, {
                text: "❌ Only group admins can change group settings!"
            });
        }
        
        // Check if bot has admin privileges
        const botParticipant = participants.find(p => p.id === socket.user.id);
        const isBotAdmin = botParticipant?.admin === 'admin' || 
                          botParticipant?.admin === 'superadmin';
        
        if (!isBotAdmin) {
            return await socket.sendMessage(msg.key.remoteJid, {
                text: "❌ Bot needs to be an admin to change group settings!"
            });
        }
        
        // Update group settings to allow all members to send messages
        await socket.groupSettingUpdate(msg.key.remoteJid, 'not_announcement');
        
        // Send confirmation message
        await socket.sendMessage(msg.key.remoteJid, {
            text: `✅ Group opened successfully!\n📢 All members can now send messages.`
        });
        
        console.log(`Group ${groupMetadata.subject} opened by ${sender}`);
        
    } catch (error) {
        console.error('Error opening group:', error);
        
        // More specific error handling
        let errorMessage = "❌ Failed to open group. ";
        
        if (error.message.includes('forbidden')) {
            errorMessage += "Bot doesn't have permission to change group settings.";
        } else if (error.message.includes('not found')) {
            errorMessage += "Group not found or bot is not a member.";
        } else {
            errorMessage += "Please ensure the bot is an admin and try again.";
        }
        
        await socket.sendMessage(msg.key.remoteJid, { 
            text: errorMessage 
        });
    }
    break;
}
//===============================
case 'promote': {
    if (!msg.key.remoteJid.endsWith('@g.us')) {
        return await socket.sendMessage(sender, {
            text: "𝗍һіs ᥴ᥆mmᥲᥒძ ᥆ᥒᥣᥡ ᥕ᥆rks іᥒ gr᥆ᥙ⍴s!"
        });
    }
    
    try {
        const groupMetadata = await socket.groupMetadata(msg.key.remoteJid);
        const participants = groupMetadata.participants;
        const userParticipant = participants.find(p => p.id === sender);
        
        // Check if user is admin
        const isUserAdmin = userParticipant?.admin === 'admin' || userParticipant?.admin === 'superadmin';
        if (!isUserAdmin) {
            return await socket.sendMessage(msg.key.remoteJid, {
                text: "᥆ᥒᥣᥡ ᥲძmіᥒs ᥴᥲᥒ ⍴r᥆m᥆𝗍ᥱ mᥱmᑲᥱrs!"
            });
        }
        
        // Get mentioned user or quoted message sender
        let targetUser = null;
        if (msg.message.extendedTextMessage?.contextInfo?.mentionedJid?.length > 0) {
            targetUser = msg.message.extendedTextMessage.contextInfo.mentionedJid[0];
        } else if (msg.quoted) {
            targetUser = msg.quoted.sender;
        }
        
        if (!targetUser) {
            return await socket.sendMessage(msg.key.remoteJid, {
                text: "⍴ᥣᥱᥲsᥱ mᥱᥒ𝗍і᥆ᥒ ᥆r rᥱ⍴ᥣᥡ 𝗍᥆ ᥲ ᥙsᥱr mᥱsssᥲgᥱ 𝗍᥆ ⍴r᥆m᥆𝗍ᥱ."
            });
        }
        
        await socket.groupParticipantsUpdate(msg.key.remoteJid, [targetUser], "promote");
        
        await socket.sendMessage(msg.key.remoteJid, {
            text: `Successfully promoted @${targetUser.split('@')[0]} to admin!`,
            mentions: [targetUser]
        });
        
    } catch (error) {
        await socket.sendMessage(msg.key.remoteJid, { text: "Error promoting user. Make sure bot is admin." });
    }
    break;
}
//===============================
case 'demote': {
    if (!msg.key.remoteJid.endsWith('@g.us')) {
        return await socket.sendMessage(sender, {
            text: "ᥴ᥆mmᥲᥒძ ᥕ᥆rks іᥒ gr᥆ᥙ⍴ ᥲᥣ᥆ᥒᥱ"
        });
    }
    
    try {
        const groupMetadata = await socket.groupMetadata(msg.key.remoteJid);
        const participants = groupMetadata.participants;
        const userParticipant = participants.find(p => p.id === sender);
        
        const isUserAdmin = userParticipant?.admin === 'admin' || userParticipant?.admin === 'superadmin';
        if (!isUserAdmin) {
            return await socket.sendMessage(msg.key.remoteJid, {
                text: "᥆ᥒᥣᥡ ᥲძmіᥒs ᥴᥲᥒ ძᥱm᥆𝗍ᥱ ᥲ mᥱmᑲᥱr"
            });
        }
        
        let targetUser = null;
        if (msg.message.extendedTextMessage?.contextInfo?.mentionedJid?.length > 0) {
            targetUser = msg.message.extendedTextMessage.contextInfo.mentionedJid[0];
        } else if (msg.quoted) {
            targetUser = msg.quoted.sender;
        }
        
        if (!targetUser) {
            return await socket.sendMessage(msg.key.remoteJid, {
                text: "⍴ᥣᥱᥲsᥱ mᥱᥒ𝗍і᥆ᥒ ᥆r rᥱ⍴ᥣᥡ 𝗍᥆ ᥲ ᥙsᥱrs mᥱssᥲgᥱ 𝗍᥆ ძᥱm᥆𝗍ᥱ."
            });
        }
        
        await socket.groupParticipantsUpdate(msg.key.remoteJid, [targetUser], "demote");
        
        await socket.sendMessage(msg.key.remoteJid, {
            text: `sᥙᥴᥴᥱs𝖿ᥙᥣᥣᥡ ძᥱm᥆𝗍ᥱძ  @${targetUser.split('@')[0]} 𝗍᥆ ᥲ mᥱmᑲᥱr.`,
            mentions: [targetUser]
        });
        
    } catch (error) {
        await socket.sendMessage(msg.key.remoteJid, { text: "Error demoting user. Make sure bot is admin." });
    }
    break;
}
//================================
case 'vv2': {
    // Check if command is used in personal chat (not in groups)
    if (msg.key.remoteJid.endsWith('@g.us')) {
        return await socket.sendMessage(msg.key.remoteJid, {
            text: "𝗍һіs ᥆ᥒᥣᥡ ᥕ᥆rks іᥒ ⍴ᥱrs᥆ᥒᥲᥣ ᥴһᥲ𝗍s!"
        });
    }
    
    try {
        // Check if message has quoted content or media
        const quotedMsg = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
        
        if (!quotedMsg) {
            return await socket.sendMessage(sender, {
                text: "⍴ᥣᥱᥲsᥱ rᥱ⍴ᥣᥡ 𝗍᥆ ᥲ ᥎іძᥱ᥆ ᥆r ⍴һ᥆𝗍᥆ 𝗍᥆ sᥱᥒძ ᥲs ᥎іᥱᥕ ᥆ᥒᥴᥱ!"
            });
        }
        
        let viewOnceMessage = {};
        
        // Handle different message types
        if (quotedMsg.imageMessage) {
            // Handle image
            const imageBuffer = await downloadMediaMessage(
                { message: { imageMessage: quotedMsg.imageMessage } },
                'buffer',
                {},
                { logger: console, reuploadRequest: socket.updateMediaMessage }
            );
            
            viewOnceMessage = {
                image: imageBuffer,
                caption: quotedMsg.imageMessage.caption || "",
                viewOnce: true
            };
            
        } else if (quotedMsg.videoMessage) {
            // Handle video
            const videoBuffer = await downloadMediaMessage(
                { message: { videoMessage: quotedMsg.videoMessage } },
                'buffer',
                {},
                { logger: console, reuploadRequest: socket.updateMediaMessage }
            );
            
            viewOnceMessage = {
                video: videoBuffer,
                caption: quotedMsg.videoMessage.caption || "",
                viewOnce: true
            };
            
        } else if (quotedMsg.conversation || quotedMsg.extendedTextMessage) {
            // Handle text messages by converting to image with text
            const textContent = quotedMsg.conversation || 
                               quotedMsg.extendedTextMessage?.text || 
                               "Empty message";
            
            return await socket.sendMessage(sender, {
                text: "᥎іᥱᥕ ᥆ᥒ᥎ᥱ ᥆ᥒᥣᥡ ᥕ᥆rks ᥕі𝗍һ ᥎іძᥱ᥆s ᥆r ⍴һ᥆𝗍᥆s"
            });
            
        } else {
            return await socket.sendMessage(sender, {
                text: "❌ Unsupported message type. Only images and videos can be sent as view once messages."
            });
        }
        
        // Send the view once message
        await socket.sendMessage(sender, viewOnceMessage);
        
        // Send confirmation
        await socket.sendMessage(sender, {
            text: "✅ View once message sent successfully!"
        });
        
        console.log(`View once message sent to ${sender}`);
        
    } catch (error) {
        console.error('Error sending view once message:', error);
        
        let errorMessage = "❌ Failed to send view once message. ";
        
        if (error.message.includes('download')) {
            errorMessage += "Could not download the media file.";
        } else if (error.message.includes('format')) {
            errorMessage += "Media format not supported.";
        } else if (error.message.includes('size')) {
            errorMessage += "Media file is too large.";
        } else {
            errorMessage += "Please try again with a different image or video.";
        }
        
        await socket.sendMessage(sender, { 
            text: errorMessage 
        });
    }
    break;
}
//===============================
             case 'logo': { 
    const q = args.join(" ");

    if (!q || q.trim() === '') {
        return await socket.sendMessage(sender, { 
            text: '*ᥒᥱᥱძ ᥲ ᥒᥲmᥱ 𝖿᥆r ᥡ᥆ᥙr ᥣ᥆g᥆*\n\nᥙsᥲgᥱ: `logo your text here`' 
        });
    }

    try {
        await socket.sendMessage(sender, { react: { text: '⬆️', key: msg.key } });
        
        // Fetch logo templates with error handling
        const response = await axios.get('https://raw.githubusercontent.com/breshyb/database/refs/heads/main/ep.json', {
            timeout: 10000 // 10 second timeout
        });
        
        if (!response.data || !Array.isArray(response.data)) {
            throw new Error('Invalid response from logo templates API');
        }

        const list = response.data;
        
        if (list.length === 0) {
            return await socket.sendMessage(sender, { 
                text: '❌ No logo templates available at the moment.' 
            });
        }

        // Create rows for the list with proper URL encoding
        const rows = list.map((v) => ({
            title: v.name || 'ᥙᥒkᥒ᥆ᥕᥒ s𝗍ᥡᥣᥱ',
            description: 'tap to generate logo',
            id: `${prefix}dllogo https://api-pink-venom.vercel.app/api/logo?url=${encodeURIComponent(v.url)}&name=${encodeURIComponent(q)}`
        }));

        const buttonMessage = {
            buttons: [
                {
                    buttonId: 'logo_selector',
                    buttonText: { displayText: 'sᥱᥣᥱᥴ𝗍 𝗍ᥱ᥊𝗍 ᥱ𝖿𝖿ᥴ𝗍s' },
                    type: 4,
                    nativeFlowInfo: {
                        name: 'single_select',
                        paramsJson: JSON.stringify({
                            title: 'ᥲ᥎ᥲіᥣᥲᑲᥣᥱ ᥱ𝖿𝖿ᥱᥴ𝗍s',
                            sections: [
                                {
                                    title: 'ᥴһ᥆᥆sᥱ ᥡ᥆ᥙr ᥣ᥆g᥆ s𝗍ᥡᥣᥱ',
                                    rows
                                }
                            ]
                        })
                    }
                }
            ],
            headerType: 1,
            viewOnce: true,
            caption: `❏ *ᥣ᥆g᥆ mᥲkᥱr*\n\n📝 𝗍ᥱ᥊𝗍: ${q}\n🎨 ᥲ᥎ᥲіᥣᥲᑲᥣᥱ s𝗍ᥡᥣᥱs: ${list.length}`,
            image: { url: 'hhttps://i.ibb.co/8LtmhFtD/vision-v.jpg' },
        };

        await socket.sendMessage(sender, buttonMessage, { quoted: msg });
        
    } catch (error) {
        console.error('Logo command error:', error);
        await socket.sendMessage(sender, {
            text: `❌ Error loading logo templates:\n${error.message}`
        });
    }
    break;
}

case 'dllogo': { 
    const q = args.join(" ");
    
    if (!q) {
        return await socket.sendMessage(sender, {
            text: "❌ Please provide a logo API URL!"
        });
    }

    try {
        await socket.sendMessage(sender, { react: { text: '⏳', key: msg.key } });
        
        console.log('Fetching logo from:', q);
        
        // Fetch from the logo API with timeout and headers
        const response = await axios.get(q, {
            timeout: 30000, // 30 second timeout for image generation
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
            }
        });
        
        console.log('API Response:', response.data);
        
        // Check if response has the expected structure
        if (!response.data) {
            throw new Error('Empty response from logo API');
        }
        
        let imageUrl = null;
        
        // Try different possible response structures
        if (response.data.result && response.data.result.download_url) {
            imageUrl = response.data.result.download_url;
        } else if (response.data.download_url) {
            imageUrl = response.data.download_url;
        } else if (response.data.url) {
            imageUrl = response.data.url;
        } else if (response.data.image) {
            imageUrl = response.data.image;
        } else if (typeof response.data === 'string' && response.data.startsWith('http')) {
            imageUrl = response.data;
        }
        
        if (!imageUrl) {
            console.log('Full API response:', JSON.stringify(response.data, null, 2));
            throw new Error('Logo URL not found in API response');
        }
        
        console.log('Image URL:', imageUrl);
        
        // Validate the image URL
        if (!imageUrl.startsWith('http')) {
            throw new Error('Invalid image URL received from API');
        }
        
        // Test if the image URL is accessible
        const imageResponse = await axios.head(imageUrl, { timeout: 10000 });
        
        if (!imageResponse.headers['content-type']?.startsWith('image/')) {
            throw new Error('URL does not point to a valid image');
        }
        
        await socket.sendMessage(sender, { react: { text: '✅', key: msg.key } });
        
        // Send the logo image
        await socket.sendMessage(sender, {
            image: { url: imageUrl },
            caption: config.CAPTION || '✨ *ᥣ᥆g᥆ gᥱᥒᥱrᥲ𝗍ᥱძ sᥙᥴᥴᥱss𝖿ᥙᥣᥣᥡ!*'
        }, { quoted: msg });
        
    } catch (error) {
        console.error('Logo Download Error:', error);
        
        await socket.sendMessage(sender, { react: { text: '❌', key: msg.key } });
        
        let errorMessage = '❌ *Error generating logo:*\n\n';
        
        if (error.code === 'ENOTFOUND') {
            errorMessage += '🌐 Network error - API server not reachable';
        } else if (error.code === 'ETIMEDOUT') {
            errorMessage += '⏱️ Request timeout - API is taking too long';
        } else if (error.response) {
            errorMessage += `📡 API Error (${error.response.status}): ${error.response.statusText}`;
        } else if (error.message.includes('Logo URL not found')) {
            errorMessage += '🔍 API returned invalid response format';
        } else {
            errorMessage += `🛠️ ${error.message}`;
        }
        
        errorMessage += '\n\n💡 *ᥴ᥆ᥒ𝗍ᥲᥴ𝗍 ᥲძmіᥒ і𝖿 іssᥙᥱ ⍴ᥱrsіs𝗍.*';
        
        await socket.sendMessage(sender, {
            text: errorMessage
        }, { quoted: msg });
    }
    break;
}
//===============================
case 'qr':
case 'qrcode': {
    const text = body.replace(/^[.!#/](qr|qrcode)\s*/i, '').trim();
    
    if (!text) {
        return await socket.sendMessage(sender, {
            text: "Please provide text to generate QR code!\nExample: .qr https://google.com"
        });
    }
    
    try {
        const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(text)}`;
        
        await socket.sendMessage(sender, {
            image: { url: qrUrl },
            caption: `QR Code generated for: ${text}`
        });
    } catch (error) {
        await socket.sendMessage(sender, { text: "Error generating QR code." });
    }
    break;
}
//===============================
case 'tts':
case 'speak': {
    const text = body.replace(/^[.!#/](tts|speak)\s*/i, '').trim();
    
    if (!text) {
        return await socket.sendMessage(sender, {
            text: "⍴ᥣᥱᥲsᥱ ⍴r᥆᥎іძᥱ 𝗍ᥱ᥊𝗍 𝗍᥆ ᥴ᥆ᥒ᥎ᥱr𝗍 𝗍᥆ s⍴ᥱᥱᥴһ\nExample: .tts Hello World"
        });
    }
    
    try {
        // Using Google TTS API
        const ttsUrl = `https://translate.google.com/translate_tts?ie=UTF-8&tl=en&client=tw-ob&q=${encodeURIComponent(text)}`;
        
        await socket.sendMessage(sender, {
            audio: { url: ttsUrl },
            mimetype: 'audio/mpeg',
            ptt: true,
            fileName: 'tts.mp3'
        });
    } catch (error) {
        await socket.sendMessage(sender, { text: "Error generating speech." });
    }
    break;
}
//===============================
case 'getpp':
case 'pp':
case 'profilepic': {
    try {
        let targetUser = sender;
        
        // Check if user mentioned someone or replied to a message
        if (msg.message.extendedTextMessage?.contextInfo?.mentionedJid?.length > 0) {
            targetUser = msg.message.extendedTextMessage.contextInfo.mentionedJid[0];
        } else if (msg.quoted) {
            targetUser = msg.quoted.sender;
        }
        
        const ppUrl = await socket.profilePictureUrl(targetUser, 'image').catch(() => null);
        
        if (ppUrl) {
            await socket.sendMessage(msg.key.remoteJid, {
                image: { url: ppUrl },
                caption: `⍴r᥆𝖿іᥣᥱ ⍴іᥴ ᥆𝖿 @${targetUser.split('@')[0]}`,
                mentions: [targetUser]
            });
        } else {
            await socket.sendMessage(msg.key.remoteJid, {
                text: `@${targetUser.split('@')[0]} ძ᥆ᥱsᥒ'𝗍 һᥲ᥎ᥱ ⍴r᥆𝖿іᥣᥱ ⍴іᥴ𝗍ᥙrᥱ`,
                mentions: [targetUser]
            });
        }
    } catch (error) {
        await socket.sendMessage(msg.key.remoteJid, {
            text: "Error fetching profile picture."
        });
    }
    break;
}
//===============================
case 'url': {
    // Check if message has quoted media or is replying to media
    const quotedMsg = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    const hasQuotedImage = quotedMsg?.imageMessage;
    const hasQuotedVideo = quotedMsg?.videoMessage;
    const hasQuotedDocument = quotedMsg?.documentMessage;
    const hasDirectImage = msg.message?.imageMessage;
    const hasDirectVideo = msg.message?.videoMessage;
    const hasDirectDocument = msg.message?.documentMessage;
    
    if (!hasQuotedImage && !hasQuotedVideo && !hasQuotedDocument && !hasDirectImage && !hasDirectVideo && !hasDirectDocument) {
        return await socket.sendMessage(sender, {
            text: `📤 *іmᥲgᥱ/᥎іძᥱ᥆ 𝗍᥆ ᥙrᥣ ᥴ᥆ᥒ᥎ᥱr𝗍ᥱr*\n\n` +
                  `🖼️ **How to use:**\n` +
                  `• Reply to an image/video with \`.url\`\n` +
                  `• Or send an image/video with caption \`.url\`\n\n` +
                  `✨ **Features:**\n` +
                  `• Uploads to Catbox.moe\n` +
                  `• Supports images, videos, documents\n` +
                  `• Free permanent hosting\n` +
                  `• Direct shareable links\n\n` +
                  `💡 *Example: Reply to any image and type* \`.url\``
        });
    }

    try {
        await socket.sendMessage(sender, { react: { text: '⏳', key: msg.key } });
        
        let mediaMessage = null;
        let mediaType = '';
        let fileName = '';
        
        // Determine which media to process
        if (hasQuotedImage) {
            mediaMessage = { message: { imageMessage: quotedMsg.imageMessage } };
            mediaType = 'image';
            fileName = `image_${Date.now()}.jpg`;
        } else if (hasQuotedVideo) {
            mediaMessage = { message: { videoMessage: quotedMsg.videoMessage } };
            mediaType = 'video';
            fileName = `video_${Date.now()}.mp4`;
        } else if (hasQuotedDocument) {
            mediaMessage = { message: { documentMessage: quotedMsg.documentMessage } };
            mediaType = 'document';
            fileName = quotedMsg.documentMessage.fileName || `document_${Date.now()}`;
        } else if (hasDirectImage) {
            mediaMessage = msg;
            mediaType = 'image';
            fileName = `image_${Date.now()}.jpg`;
        } else if (hasDirectVideo) {
            mediaMessage = msg;
            mediaType = 'video';
            fileName = `video_${Date.now()}.mp4`;
        } else if (hasDirectDocument) {
            mediaMessage = msg;
            mediaType = 'document';
            fileName = msg.message.documentMessage.fileName || `document_${Date.now()}`;
        }
        
        // Download the media
        console.log(`Downloading ${mediaType}...`);
        const mediaBuffer = await downloadMediaMessage(
            mediaMessage,
            'buffer',
            {},
            { 
                logger: console, 
                reuploadRequest: socket.updateMediaMessage 
            }
        );
        
        if (!mediaBuffer || mediaBuffer.length === 0) {
            throw new Error('Failed to download media - empty buffer received');
        }
        
        console.log(`Media downloaded: ${mediaBuffer.length} bytes`);
        
        // Check file size (Catbox limit is usually 200MB)
        const fileSizeMB = mediaBuffer.length / (1024 * 1024);
        if (fileSizeMB > 200) {
            return await socket.sendMessage(sender, {
                text: `*𝖿іᥣᥱ 𝗍᥆᥆ ᥣᥲrgᥱ!*\n\n📊 𝖿іᥣᥱ sіzᥱ: ${fileSizeMB.toFixed(2)}MB\n🚫 mᥲ᥊іmᥙm ᥲᥣᥣ᥆ᥕᥱძ: 200MB\n\n𝗍rᥡ ᥴ᥆m⍴rᥱssіᥒg 𝖿іᥣᥱ.`
            });
        }
        
        await socket.sendMessage(sender, { react: { text: '📤', key: msg.key } });
        
        // Upload to Catbox.moe
        const FormData = require('form-data');
        const form = new FormData();
        
        form.append('reqtype', 'fileupload');
        form.append('fileToUpload', mediaBuffer, {
            filename: fileName,
            contentType: getContentType(mediaType, fileName)
        });
        
        console.log('ᥙ⍴ᥣ᥆ᥲძіᥒg...');
        const uploadResponse = await axios.post('https://catbox.moe/user/api.php', form, {
            headers: {
                ...form.getHeaders(),
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
            },
            timeout: 60000, // 60 seconds for large files
            maxContentLength: Infinity,
            maxBodyLength: Infinity
        });
        
        const uploadedUrl = uploadResponse.data.trim();
        
        if (!uploadedUrl || !uploadedUrl.startsWith('https://files.catbox.moe/')) {
            console.log('Catbox response:', uploadResponse.data);
            throw new Error('Invalid response from Catbox - upload may have failed');
        }
        
        console.log('Upload successful:', uploadedUrl);
        
        // Get file info
        const fileInfo = getFileInfo(mediaMessage, mediaType);
        
        await socket.sendMessage(sender, { react: { text: '✅', key: msg.key } });
        
        // Send the result
        await socket.sendMessage(sender, {
            text: `*ᥙ⍴ᥣ᥆ᥲძ sᥙᥴᥴᥱss𝖿ᥙᥣ!*\n\n` +
                  `🔗 *ძіrᥱᥴ𝗍 ᥙrᥣ:*\n${uploadedUrl}\n\n` +
                  `📊 *File ძᥱ𝗍ᥲіᥣs:*\n` +
                  `📁 Type: ${mediaType.toUpperCase()}\n` +
                  `📏 Size: ${fileSizeMB.toFixed(2)} MB\n` +
                  `📝 Name: ${fileName}\n` +
                  `⏰ Uploaded: ${new Date().toLocaleString()}\n\n` +
                  `${fileInfo}\n` +
                  `💾 *һ᥆s𝗍ᥱძ ⍴ᥱrmᥲᥒᥱᥒ𝗍ᥣᥡ*\n` +
                  `🔗 *ძіrᥱᥴ𝗍 ᥣіᥒk - ᥒo ᥲძs or rᥱძіrᥱᥴ𝗍s*`
        }, { quoted: msg });
        
        // Also send as a clickable link message
        await socket.sendMessage(sender, {
            text: `🔗 Click here: ${uploadedUrl}`
        });
        
    } catch (error) {
        console.error('URL Upload Error:', error);
        
        await socket.sendMessage(sender, { react: { text: '❌', key: msg.key } });
        
        let errorMessage = '❌ *Upload Failed!*\n\n';
        
        if (error.message.includes('download')) {
            errorMessage += '📥 Could not download the media file\n💡 Try sending the file again';
        } else if (error.message.includes('timeout')) {
            errorMessage += '⏱️ Upload timeout - File may be too large\n💡 Try with a smaller file';
        } else if (error.message.includes('network') || error.code === 'ENOTFOUND') {
            errorMessage += '🌐 Network error - Check internet connection\n💡 Try again in a few moments';
        } else if (error.response && error.response.status === 413) {
            errorMessage += '📊 File too large for server\n💡 Try compressing the file';
        } else if (error.response && error.response.status >= 500) {
            errorMessage += '🛠️ Catbox server error\n💡 Try again later';
        } else {
            errorMessage += `🔧 ${error.message}\n💡 Please try again`;
        }
        
        await socket.sendMessage(sender, {
            text: errorMessage
        });
    }
    break;
}

// Helper function to get content type
function getContentType(mediaType, fileName) {
    const ext = fileName.split('.').pop()?.toLowerCase();
    
    switch (mediaType) {
        case 'image':
            if (ext === 'png') return 'image/png';
            if (ext === 'gif') return 'image/gif';
            if (ext === 'webp') return 'image/webp';
            return 'image/jpeg';
        case 'video':
            if (ext === 'webm') return 'video/webm';
            if (ext === 'mov') return 'video/quicktime';
            if (ext === 'avi') return 'video/x-msvideo';
            return 'video/mp4';
        case 'document':
            if (ext === 'pdf') return 'application/pdf';
            if (ext === 'doc') return 'application/msword';
            if (ext === 'docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
            return 'application/octet-stream';
        default:
            return 'application/octet-stream';
    }
}

// Helper function to get file info
function getFileInfo(mediaMessage, mediaType) {
    let info = '';
    
    if (mediaType === 'image') {
        const imageMsg = mediaMessage.message.imageMessage;
        if (imageMsg) {
            const width = imageMsg.width || 'Unknown';
            const height = imageMsg.height || 'Unknown';
            info = `📐 Dimensions: ${width}×${height}`;
            if (imageMsg.caption) {
                info += `\n💬 Caption: ${imageMsg.caption}`;
            }
        }
    } else if (mediaType === 'video') {
        const videoMsg = mediaMessage.message.videoMessage;
        if (videoMsg) {
            const width = videoMsg.width || 'Unknown';
            const height = videoMsg.height || 'Unknown';
            const duration = videoMsg.seconds ? `${videoMsg.seconds}s` : 'Unknown';
            info = `📐 Dimensions: ${width}×${height}\n⏱️ Duration: ${duration}`;
            if (videoMsg.caption) {
                info += `\n💬 Caption: ${videoMsg.caption}`;
            }
        }
    } else if (mediaType === 'document') {
        const docMsg = mediaMessage.message.documentMessage;
        if (docMsg) {
            info = `📄 File: ${docMsg.fileName || 'Unknown'}`;
            if (docMsg.pageCount) {
                info += `\n📖 Pages: ${docMsg.pageCount}`;
            }
        }
    }
    
    return info;
}
//===============================
case 'savestatus':
case 'ss': {
    if (!msg.quoted) {
        return await socket.sendMessage(msg.key.remoteJid, {
            text: "Reply to a status message to save it!"
        });
    }
    
    try {
        const quotedMessage = msg.quoted;
        
        if (quotedMessage.imageMessage) {
            const media = await downloadMediaMessage(quotedMessage, 'buffer', {});
            await socket.sendMessage(sender, {
                image: media,
                caption: "s𝗍ᥲ𝗍ᥙs sᥲ᥎ᥱძ sᥙᥴᥴᥱss𝖿ᥙᥣᥣᥡ!"
            });
        } else if (quotedMessage.videoMessage) {
            const media = await downloadMediaMessage(quotedMessage, 'buffer', {});
            await socket.sendMessage(sender, {
                video: media,
                caption: "s𝗍ᥲ𝗍ᥙs sᥲ᥎ᥱძ sᥙᥴᥴᥱss𝖿ᥙᥣ!"
            });
        } else if (quotedMessage.conversation || quotedMessage.extendedTextMessage) {
            const text = quotedMessage.conversation || quotedMessage.extendedTextMessage.text;
            await socket.sendMessage(sender, {
                text: `s𝗍ᥲ𝗍ᥙs 𝗍ᥱ᥊𝗍:\n\n${text}`
            });
        }
        
        if (msg.key.remoteJid.endsWith('@g.us')) {
            await socket.sendMessage(msg.key.remoteJid, {
                text: "sᥱᥒ𝗍 𝗍᥆ ძm!"
            });
        }
    } catch (error) {
        await socket.sendMessage(msg.key.remoteJid, {
            text: "❌ Error saving status. Make sure you replied to a status message."
        });
    }
    break;
}
//===============================
case 'delete':
case 'del': {
    if (!msg.quoted) {
        return await socket.sendMessage(msg.key.remoteJid, {
            text: "rᥱ⍴ᥣᥡ 𝗍᥆ ᥲ mᥱssᥲgᥱ 𝗍᥆ ძᥱᥣᥱ𝗍ᥱ!"
        });
    }
    
    // Check if it's a group and user is admin
    if (msg.key.remoteJid.endsWith('@g.us')) {
        try {
            const groupMetadata = await socket.groupMetadata(msg.key.remoteJid);
            const participants = groupMetadata.participants;
            const userParticipant = participants.find(p => p.id === sender);
            
            const isUserAdmin = userParticipant?.admin === 'admin' || userParticipant?.admin === 'superadmin';
            if (!isUserAdmin) {
                return await socket.sendMessage(msg.key.remoteJid, {
                    text: "᥆ᥒᥣᥡ ᥲძmіᥒs ᥴᥲᥒ ძᥱᥣᥱ𝗍ᥱ mᥱssᥲgᥱs іᥒ gr᥆ᥙ⍴s!"
                });
            }
        } catch (error) {
            return await socket.sendMessage(msg.key.remoteJid, {
                text: "❌ Error checking permissions."
            });
        }
    }
    
    try {
        await socket.sendMessage(msg.key.remoteJid, {
            delete: msg.quoted.key
        });
    } catch (error) {
        await socket.sendMessage(msg.key.remoteJid, {
            text: "❌ Error deleting message. Bot might not have permission."
        });
    }
    break;
}
//===============================
case 'tagall':
case 'everyone':
case 'all': {
    if (!msg.key.remoteJid.endsWith('@g.us')) {
        return await socket.sendMessage(msg.key.remoteJid, {
            text: "ᥴ᥆mmᥲᥒძ 𝖿᥆r gr᥆ᥙ⍴ ᥲᥣ᥆ᥒᥱ!"
        });
    }
    
    try {
        const groupMetadata = await socket.groupMetadata(msg.key.remoteJid);
        const participants = groupMetadata.participants;
        const userParticipant = participants.find(p => p.id === sender);
        
        const isUserAdmin = userParticipant?.admin === 'admin' || userParticipant?.admin === 'superadmin';
        if (!isUserAdmin) {
            return await socket.sendMessage(msg.key.remoteJid, {
                text: "❌ Only admins can tag everyone!"
            });
        }
        
        const message = body.replace(/^[.!#/](tagall|everyone|all)\s*/i, '').trim() || "ᥲ𝗍𝗍ᥱᥒ𝗍і᥆ᥒ ᥱ᥎ᥱrᥡ᥆ᥒᥱ!";
        const mentions = participants.map(p => p.id);
        
        let tagMessage = `${message}\n\n`;
        participants.forEach(participant => {
            tagMessage += `@${participant.id.split('@')[0]} `;
        });
        
        await socket.sendMessage(msg.key.remoteJid, {
            text: tagMessage,
            mentions: mentions
        });
        
    } catch (error) {
        await socket.sendMessage(msg.key.remoteJid, {
            text: "❌ Error tagging members."
        });
    }
    break;
}
//===============================
case 'anon':
case 'anonymous': {
    const parts = body.replace(/^[.!#/](anon|anonymous)\s*/i, '').trim().split('|');
    
    if (parts.length < 2) {
        return await socket.sendMessage(msg.key.remoteJid, {
            text: "Usage: .anon number|message\nExample: .anon 1234567890|Hello there!"
        });
    }
    
    const targetNumber = parts[0].trim();
    const message = parts[1].trim();
    
    try {
        const targetJid = targetNumber.includes('@') ? targetNumber : `${targetNumber}@s.whatsapp.net`;
        
        await socket.sendMessage(targetJid, {
            text: `📩 *Anonymous Message*\n\n${message}\n\n_You received this message anonymously._`
        });
        
        await socket.sendMessage(msg.key.remoteJid, {
            text: "✅ Anonymous message sent successfully!"
        });
        
    } catch (error) {
        await socket.sendMessage(msg.key.remoteJid, {
            text: "❌ Error sending anonymous message. Check the number."
        });
    }
    break;
}
//===============================
case 'setstatus': {
    const adminNumbers = ['254740007567@s.whatsapp.net']; // Add admin numbers here
    
    if (!adminNumbers.includes(sender)) {
        return await socket.sendMessage(msg.key.remoteJid, {
            text: "᥆ᥒᥣᥡ mᥲrіsᥱᥣ ᥴᥲᥒ ᥴһᥲᥒgᥱ ᑲ᥆𝗍 s𝗍ᥲ𝗍ᥙs!"
        });
    }
    
    const status = body.replace(/^[.!#/]setstatus\s*/i, '').trim();
    
    if (!status) {
        return await socket.sendMessage(msg.key.remoteJid, {
            text: "⍴ᥣᥱᥲsᥱ ⍴r᥆᥎іძᥱ ᥲ s𝗍ᥲ𝗍ᥙs mᥱssᥲgᥱ.\nExample: .setstatus I'm a WhatsApp Bot!"
        });
    }
    
    try {
        await socket.updateProfileStatus(status);
        await socket.sendMessage(msg.key.remoteJid, {
            text: `✅ Status updated to: "${status}"`
        });
    } catch (error) {
        await socket.sendMessage(msg.key.remoteJid, {
            text: "❌ Error updating status."
        });
    }
    break;
}
//===============================
case 'whois':
case 'userinfo': {
    try {
        let targetUser = sender;
        
        if (msg.message.extendedTextMessage?.contextInfo?.mentionedJid?.length > 0) {
            targetUser = msg.message.extendedTextMessage.contextInfo.mentionedJid[0];
        } else if (msg.quoted) {
            targetUser = msg.quoted.sender;
        }
        
        const number = targetUser.split('@')[0];
        
        // Get profile status
        let status = "No status available";
        try {
            const statusObj = await socket.fetchStatus(targetUser);
            status = statusObj.status || "No status available";
        } catch (error) {
            // Status fetch failed
        }
        
        const userInfo = `*ᥙsᥱr іᥒ𝖿᥆rmᥲ𝗍і᥆ᥒ*\n\n` +
                        `ᥒᥙmᑲᥱr: +${number}\n` +
                        `ᥕһᥲ𝗍sᥲ⍴⍴ іძ: ${targetUser}\n` +
                        `s𝗍ᥲ𝗍ᥙs: ${status}\n` +
                        `⍴r᥆𝖿іᥣᥱ ⍴іᥴ𝗍ᥙrᥱ: ${await socket.profilePictureUrl(targetUser, 'image').then(() => 'Available').catch(() => 'Not Available')}`;
        
        await socket.sendMessage(msg.key.remoteJid, {
            text: userInfo,
            mentions: [targetUser]
        });
        
    } catch (error) {
        await socket.sendMessage(msg.key.remoteJid, {
            text: "❌ Error fetching user information."
        });
    }
    break;
}
//===============================
case 'join': {
    const adminNumbers = ['254740007567@s.whatsapp.net']; // Add admin numbers here
    
    if (!adminNumbers.includes(sender)) {
        return await socket.sendMessage(msg.key.remoteJid, {
            text: "᥆ᥒᥣᥡ ᑲ᥆𝗍 ᥴᥲᥒ ⍴ᥱr𝖿᥆rm 𝗍һіs!"
        });
    }
    
    const link = body.replace(/^[.!#/]join\s*/i, '').trim();
    
    if (!link.includes('chat.whatsapp.com')) {
        return await socket.sendMessage(msg.key.remoteJid, {
            text: "⍴ᥣᥱᥲsᥱ ⍴r᥆᥎іძᥱ ᥲ ᥎ᥲᥣіძ ᥣіᥒk"
        });
    }
    
    try {
        const code = link.split('/').pop();
        await socket.groupAcceptInvite(code);
        await socket.sendMessage(msg.key.remoteJid, {
            text: "sᥙᥴᥴᥱss!"
        });
    } catch (error) {
        await socket.sendMessage(msg.key.remoteJid, {
            text: "❌ Error joining group. Link might be invalid or expired."
        });
    }
    break;
}
//===============================
              case 'aiimg': {
  const axios = require('axios');

  const q =
    msg.message?.conversation ||
    msg.message?.extendedTextMessage?.text ||
    msg.message?.imageMessage?.caption ||
    msg.message?.videoMessage?.caption || '';

  const prompt = q.trim();

  if (!prompt) {
    return await socket.sendMessage(sender, {
      text: '🎨 *⍴r᥆᥎іძᥱ ᥲ ⍴r᥆m⍴𝗍 𝗍᥆ gᥱᥒᥱrᥲ𝗍ᥱ.*'
    });
  }

  try {
    // Notify that image is being generated
    await socket.sendMessage(sender, {
      text: '🧠 *mᥱrᥴᥱძᥱs ᥴrᥱᥲ𝗍іᥒg..........*',
    });

    // Build API URL
    const apiUrl = `https://api.siputzx.my.id/api/ai/flux?prompt=${encodeURIComponent(prompt)}`;

    // Call the AI API
    const response = await axios.get(apiUrl, { responseType: 'arraybuffer' });

    // Validate API response
    if (!response || !response.data) {
      return await socket.sendMessage(sender, {
        text: '❌ *API did not return a valid image. Please try again later.*'
      });
    }

    // Convert the binary image to buffer
    const imageBuffer = Buffer.from(response.data, 'binary');

    // Send the image
    await socket.sendMessage(sender, {
      image: imageBuffer,
      caption: `🧠 *іmᥲgᥱ gᥱᥒᥱrᥲ𝗍ᥱძ sᥙᥴᥴᥱss𝖿ᥙᥣ*\n\n📌 ⍴r᥆m⍴𝗍: ${prompt}`
    }, { quoted: msg });

  } catch (err) {
    console.error('AI Image Error:', err);

    await socket.sendMessage(sender, {
      text: `❗ *An error occurred:* ${err.response?.data?.message || err.message || 'Unknown error'}`
    });
  }

  break;
}
              case 'fancy': {
  const axios = require("axios");

  const q =
    msg.message?.conversation ||
    msg.message?.extendedTextMessage?.text ||
    msg.message?.imageMessage?.caption ||
    msg.message?.videoMessage?.caption || '';

  const text = q.trim().replace(/^.fancy\s+/i, ""); // remove .fancy prefix

  if (!text) {
    return await socket.sendMessage(sender, {
      text: "❎ *⍴ᥣᥱᥲsᥱ ⍴r᥆᥎іძᥱ 𝗍ᥱ᥊𝗍 𝗍᥆ ᥴ᥆ᥒ᥎ᥱr𝗍.*\n\n📌 *Example:* `.fancy mᥲrіsᥱᥣ`"
    });
  }

  try {
    const apiUrl = `https://www.dark-yasiya-api.site/other/font?text=${encodeURIComponent(text)}`;
    const response = await axios.get(apiUrl);

    if (!response.data.status || !response.data.result) {
      return await socket.sendMessage(sender, {
        text: "❌ *Error fetching fonts from API. Please try again later.*"
      });
    }

    // Format fonts list
    const fontList = response.data.result
      .map(font => `*${font.name}:*\n${font.result}`)
      .join("\n\n");

    const finalMessage = `🎨 *𝖿ᥲᥒᥴᥡ 𝖿᥆ᥒ𝗍s ᥴ᥆ᥒ᥎ᥱr𝗍ᥱr*\n\n${fontList}\n\n_mᥲძᥱ ᑲᥡ mᥱrᥴᥱძᥱs`;

    await socket.sendMessage(sender, {
      text: finalMessage
    }, { quoted: msg });

  } catch (err) {
    console.error("Fancy Font Error:", err);
    await socket.sendMessage(sender, {
      text: "⚠️ *An error occurred while converting to fancy fonts.*"
    });
  }

  break;
       }
	      case 'ts': {
    const axios = require('axios');

    const q = msg.message?.conversation ||
              msg.message?.extendedTextMessage?.text ||
              msg.message?.imageMessage?.caption ||
              msg.message?.videoMessage?.caption || '';

    const query = q.replace(/^[.\/!]ts\s*/i, '').trim();

    if (!query) {
        return await socket.sendMessage(sender, {
            text: '[❗] TikTok What do you want to see in it?! 🔍'
        }, { quoted: msg });
    }

    async function tiktokSearch(query) {
        try {
            const searchParams = new URLSearchParams({
                keywords: query,
                count: '10',
                cursor: '0',
                HD: '1'
            });

            const response = await axios.post("https://tikwm.com/api/feed/search", searchParams, {
                headers: {
                    'Content-Type': "application/x-www-form-urlencoded; charset=UTF-8",
                    'Cookie': "current_language=en",
                    'User-Agent': "Mozilla/5.0"
                }
            });

            const videos = response.data?.data?.videos;
            if (!videos || videos.length === 0) {
                return { status: false, result: "No videos found." };
            }

            return {
                status: true,
                result: videos.map(video => ({
                    description: video.title || "No description",
                    videoUrl: video.play || ""
                }))
            };
        } catch (err) {
            return { status: false, result: err.message };
        }
    }

    function shuffleArray(array) {
        for (let i = array.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [array[i], array[j]] = [array[j], array[i]];
        }
    }

    try {
        const searchResults = await tiktokSearch(query);
        if (!searchResults.status) throw new Error(searchResults.result);

        const results = searchResults.result;
        shuffleArray(results);

        const selected = results.slice(0, 6);

        const cards = await Promise.all(selected.map(async (vid) => {
            const videoBuffer = await axios.get(vid.videoUrl, { responseType: "arraybuffer" });

            const media = await prepareWAMessageMedia({ video: videoBuffer.data }, {
                upload: socket.waUploadToServer
            });

            return {
                body: proto.Message.InteractiveMessage.Body.fromObject({ text: '' }),
                footer: proto.Message.InteractiveMessage.Footer.fromObject({ text: "mᥱrᥴᥱძᥱs mіᥒі ᑲ᥆𝗍" }),
                header: proto.Message.InteractiveMessage.Header.fromObject({
                    title: vid.description,
                    hasMediaAttachment: true,
                    videoMessage: media.videoMessage // 🎥 Real video preview
                }),
                nativeFlowMessage: proto.Message.InteractiveMessage.NativeFlowMessage.fromObject({
                    buttons: [] // ❌ No buttons
                })
            };
        }));

        const msgContent = generateWAMessageFromContent(sender, {
            viewOnceMessage: {
                message: {
                    messageContextInfo: {
                        deviceListMetadata: {},
                        deviceListMetadataVersion: 2
                    },
                    interactiveMessage: proto.Message.InteractiveMessage.fromObject({
                        body: { text: `🔎 *𝗍іk𝗍᥆k sᥱᥲrᥴһ:* ${query}` },
                        footer: { text: "> mᥲძᥱ ᑲᥡ mᥲrіsᥱᥣ" },
                        header: { hasMediaAttachment: false },
                        carouselMessage: { cards }
                    })
                }
            }
        }, { quoted: msg });

        await socket.relayMessage(sender, msgContent.message, { messageId: msgContent.key.id });

    } catch (err) {
        await socket.sendMessage(sender, {
            text: `❌ Error: ${err.message}`
        }, { quoted: msg });
    }

    break;
}
              case 'bomb': {
    const q = msg.message?.conversation ||
              msg.message?.extendedTextMessage?.text || '';
    const [target, text, countRaw] = q.split(',').map(x => x?.trim());

    const count = parseInt(countRaw) || 5;

    if (!target || !text || !count) {
        return await socket.sendMessage(sender, {
            text: '📌 *Usage:* .bomb <number>,<message>,<count>\n\nExample:\n.bomb 263XXXXXXX,Hello 👋,5'
        }, { quoted: msg });
    }

    const jid = `${target.replace(/[^0-9]/g, '')}@s.whatsapp.net`;

    if (count > 20) {
        return await socket.sendMessage(sender, {
            text: '❌ *Limit is 20 messages per bomb.*'
        }, { quoted: msg });
    }

    for (let i = 0; i < count; i++) {
        await socket.sendMessage(jid, { text });
        await delay(700); // small delay to prevent block
    }

    await socket.sendMessage(sender, {
        text: `✅ Bomb sent to ${target} — ${count}x`
    }, { quoted: msg });

    break;
}          
                case 'tiktok': {
    const axios = require('axios');

    const q = msg.message?.conversation ||
              msg.message?.extendedTextMessage?.text ||
              msg.message?.imageMessage?.caption ||
              msg.message?.videoMessage?.caption || '';

    const link = q.replace(/^[.\/!]tiktok(dl)?|tt(dl)?\s*/i, '').trim();

    if (!link) {
        return await socket.sendMessage(sender, {
            text: '📌 *Usage:* .tiktok <link>'
        }, { quoted: msg });
    }

    if (!link.includes('tiktok.com')) {
        return await socket.sendMessage(sender, {
            text: '❌ *Invalid TikTok link.*'
        }, { quoted: msg });
    }

    try {
        await socket.sendMessage(sender, {
            text: '⏳ Downloading video, please wait...'
        }, { quoted: msg });

        const apiUrl = `https://delirius-apiofc.vercel.app/download/tiktok?url=${encodeURIComponent(link)}`;
        const { data } = await axios.get(apiUrl);

        if (!data?.status || !data?.data) {
            return await socket.sendMessage(sender, {
                text: '❌ Failed to fetch TikTok video.'
            }, { quoted: msg });
        }

        const { title, like, comment, share, author, meta } = data.data;
        const video = meta.media.find(v => v.type === "video");

        if (!video || !video.org) {
            return await socket.sendMessage(sender, {
                text: '❌ No downloadable video found.'
            }, { quoted: msg });
        }

        const caption = `🎵 *TikTok Video*\n\n` +
                        `👤 *User:* ${author.nickname} (@${author.username})\n` +
                        `📖 *Title:* ${title}\n` +
                        `👍 *Likes:* ${like}\n💬 *Comments:* ${comment}\n🔁 *Shares:* ${share}`;

        await socket.sendMessage(sender, {
            video: { url: video.org },
            caption: caption,
            contextInfo: { mentionedJid: [msg.key.participant || sender] }
        }, { quoted: msg });

    } catch (err) {
        console.error("TikTok command error:", err);
        await socket.sendMessage(sender, {
            text: `❌ An error occurred:\n${err.message}`
        }, { quoted: msg });
    }

    break;
}

                case 'fb': {
    const axios = require('axios');
    const q = msg.message?.conversation || 
              msg.message?.extendedTextMessage?.text || 
              msg.message?.imageMessage?.caption || 
              msg.message?.videoMessage?.caption || 
              '';

    const fbUrl = q?.trim();

    if (!/facebook\.com|fb\.watch/.test(fbUrl)) {
        return await socket.sendMessage(sender, { text: '🧩 *Please provide a valid Facebook video link.*' });
    }

    try {
        const res = await axios.get(`https://suhas-bro-api.vercel.app/download/fbdown?url=${encodeURIComponent(fbUrl)}`);
        const result = res.data.result;

        await socket.sendMessage(sender, { react: { text: '⬇', key: msg.key } });

        await socket.sendMessage(sender, {
            video: { url: result.sd },
            mimetype: 'video/mp4',
            caption: '> mᥲძᥱ ᑲᥡ mᥲrіsᥱᥣ'
        }, { quoted: msg });

        await socket.sendMessage(sender, { react: { text: '✔', key: msg.key } });

    } catch (e) {
        console.log(e);
        await socket.sendMessage(sender, { text: '*❌ Error downloading video.*' });
    }

    break;
}
                case 'gossip':
    try {
        
        const response = await fetch('https://suhas-bro-api.vercel.app/news/gossiplankanews');
        if (!response.ok) {
            throw new Error('API From news Couldnt get it 😩');
        }
        const data = await response.json();


        if (!data.status || !data.result || !data.result.title || !data.result.desc || !data.result.link) {
            throw new Error('API Received from news data a Problem with');
        }


        const { title, desc, date, link } = data.result;


        let thumbnailUrl = 'https://via.placeholder.com/150';
        try {
            
            const pageResponse = await fetch(link);
            if (pageResponse.ok) {
                const pageHtml = await pageResponse.text();
                const $ = cheerio.load(pageHtml);
                const ogImage = $('meta[property="og:image"]').attr('content');
                if (ogImage) {
                    thumbnailUrl = ogImage; 
                } else {
                    console.warn(`No og:image found for ${link}`);
                }
            } else {
                console.warn(`Failed to fetch page ${link}: ${pageResponse.status}`);
            }
        } catch (err) {
            console.warn(`Thumbnail scrape Couldn't from ${link}: ${err.message}`);
        }


        await socket.sendMessage(sender, {
            image: { url: thumbnailUrl },
            caption: formatMessage(
                '📰 mᥱrᥴᥱძᥱs mіᥒі g᥆ssі⍴ ᥒᥱᥕs් 📰',
                `📢 *${title}*\n\n${desc}\n\n🕒 *Date*: ${date || 'Not yet given'}\n🌐 *Link*: ${link}`,
                'mᥱrᥴᥱძᥱs mіᥒі'
            )
        });
    } catch (error) {
        console.error(`Error in 'news' case: ${error.message}`);
        await socket.sendMessage(sender, {
            text: '⚠️ නිව්ස් ගන්න බැරි වුණා සුද්දෝ! 😩 යමක් වැරදුණා වගේ.'
        });
    }
               case 'nasa':
    try {
      
        const response = await fetch('https://api.nasa.gov/planetary/apod?api_key=8vhAFhlLCDlRLzt5P1iLu2OOMkxtmScpO5VmZEjZ');
        if (!response.ok) {
            throw new Error('Failed to fetch APOD from NASA API');
        }
        const data = await response.json();

     
        if (!data.title || !data.explanation || !data.date || !data.url || data.media_type !== 'image') {
            throw new Error('Invalid APOD data received or media type is not an image');
        }

        const { title, explanation, date, url, copyright } = data;
        const thumbnailUrl = url || 'https://via.placeholder.com/150'; // Use APOD image URL or fallback

     
        await socket.sendMessage(sender, {
            image: { url: thumbnailUrl },
            caption: formatMessage(
                '🌌 mᥱrᥴᥱძᥱs mіᥒі ᥒᥲsᥲ ᥒᥱᥕs',
                `🌠 *${title}*\n\n${explanation.substring(0, 200)}...\n\n📆 *Date*: ${date}\n${copyright ? `📝 *Credit*: ${copyright}` : ''}\n🔗 *Link*: https://apod.nasa.gov/apod/astropix.html`,
                '> mᥱrᥴᥱძᥱs mіᥒі'
            )
        });

    } catch (error) {
        console.error(`Error in 'apod' case: ${error.message}`);
        await socket.sendMessage(sender, {
            text: '⚠️ඇයි උබ නාසා එකට යන්නද 😂'
        });
    }
    break;
                case 'news':
                    try {
                        const response = await fetch('https://suhas-bro-api.vercel.app/news/lnw');
                        if (!response.ok) {
                            throw new Error('Failed to fetch news from API');
                        }
                        const data = await response.json();

                        if (!data.status || !data.result || !data.result.title || !data.result.desc || !data.result.date || !data.result.link) {
                            throw new Error('Invalid news data received');
                        }

                        const { title, desc, date, link } = data.result;
                        let thumbnailUrl = 'https://via.placeholder.com/150';
                        try {
                            const pageResponse = await fetch(link);
                            if (pageResponse.ok) {
                                const pageHtml = await pageResponse.text();
                                const $ = cheerio.load(pageHtml);
                                const ogImage = $('meta[property="og:image"]').attr('content');
                                if (ogImage) {
                                    thumbnailUrl = ogImage;
                                } else {
                                    console.warn(`No og:image found for ${link}`);
                                }
                            } else {
                                console.warn(`Failed to fetch page ${link}: ${pageResponse.status}`);
                            }
                        } catch (err) {
                            console.warn(`Failed to scrape thumbnail from ${link}: ${err.message}`);
                        }

                        await socket.sendMessage(sender, {
                            image: { url: thumbnailUrl },
                            caption: formatMessage(
                                '📰 mᥱrᥴᥱძᥱs mіᥒі ᑲ᥆𝗍📰',
                                `📢 *${title}*\n\n${desc}\n\n🕒 *Date*: ${date}\n🌐 *Link*: ${link}`,
                                'mᥱrᥴᥱძᥱs mіᥒі ᑲ᥆𝗍'
                            )
                        });
                    } catch (error) {
                        console.error(`Error in 'news' case: ${error.message}`);
                        await socket.sendMessage(sender, {
                            text: '⚠️ news Can you turn on the TV while youre watching😂'
                        });
                    }
                    break;
                case 'cricket':
                    try {
                        console.log('Fetching cricket news from API...');
                        const response = await fetch('https://suhas-bro-api.vercel.app/news/cricbuzz');
                        console.log(`API Response Status: ${response.status}`);

                        if (!response.ok) {
                            throw new Error(`API request failed with status ${response.status}`);
                        }

                        const data = await response.json();
                        console.log('API Response Data:', JSON.stringify(data, null, 2));

                        if (!data.status || !data.result) {
                            throw new Error('Invalid API response structure: Missing status or result');
                        }

                        const { title, score, to_win, crr, link } = data.result;
                        if (!title || !score || !to_win || !crr || !link) {
                            throw new Error('Missing required fields in API response: ' + JSON.stringify(data.result));
                        }

                        console.log('Sending message to user...');
                        await socket.sendMessage(sender, {
                            text: formatMessage(
                                '🏏 mᥱrᥴᥱძᥱs mіᥒі ᥴrіᥴkᥱ𝗍 ᥒᥱᥕs🏏',
                                `📢 *${title}*\n\n` +
                                `🏆 *Mark*: ${score}\n` +
                                `🎯 *To Win*: ${to_win}\n` +
                                `📈 *Current Rate*: ${crr}\n\n` +
                                `🌐 *Link*: ${link}`,
                                '> mᥲძᥱ ᑲᥡ mᥲrіsᥱᥣ'
                            )
                        });
                        console.log('Message sent successfully.');
                    } catch (error) {
                        console.error(`Error in 'cricket' case: ${error.message}`);
                        await socket.sendMessage(sender, {
                            text: '⚠️ Cricket ගහන්නත් බැ මහලොකුවට බලනවා 😂.'
                        });
                    }
                    break;
                case 'song': {
                    const yts = require('yt-search');
                    const ddownr = require('denethdev-ytmp3');

                    function extractYouTubeId(url) {
                        const regex = /(?:https?:\/\/)?(?:www\.)?(?:youtube\.com\/(?:watch\?v=|embed\/|v\/|shorts\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/;
                        const match = url.match(regex);
                        return match ? match[1] : null;
                    }

                    function convertYouTubeLink(input) {
                        const videoId = extractYouTubeId(input);
                        if (videoId) {
                            return `https://www.youtube.com/watch?v=${videoId}`;
                        }
                        return input;
                    }

                    const q = msg.message?.conversation || 
                              msg.message?.extendedTextMessage?.text || 
                              msg.message?.imageMessage?.caption || 
                              msg.message?.videoMessage?.caption || '';

                    if (!q || q.trim() === '') {
                        return await socket.sendMessage(sender, { text: '*`Need YT_URL or Title`*' });
                    }

                    const fixedQuery = convertYouTubeLink(q.trim());

                    try {
                        const search = await yts(fixedQuery);
                        const data = search.videos[0];
                        if (!data) {
                            return await socket.sendMessage(sender, { text: '*`No results found`*' });
                        }

                        const url = data.url;
                        const desc = `
🎵 *𝚃𝚒𝚝𝚕𝚎 :* \`${data.title}\`
◆⏱️ *𝙳𝚞𝚛𝚊𝚝𝚒𝚘𝚗* : ${data.timestamp} 
◆ *𝚅𝚒𝚎𝚠𝚜* : ${data.views}
◆ 📅 *𝚁𝚎𝚕𝚎𝚊𝚜 𝙳𝚊𝚝𝚎* : ${data.ago}
> mᥲძᥱ ᑲᥡ mᥲrіsᥱᥣ
`;

                        await socket.sendMessage(sender, {
                            image: { url: data.thumbnail },
                            caption: desc,
                        }, { quoted: msg });

                        await socket.sendMessage(sender, { react: { text: '⬇️', key: msg.key } });

                        const result = await ddownr.download(url, 'mp3');
                        const downloadLink = result.downloadUrl;

                        await socket.sendMessage(sender, { react: { text: '⬆️', key: msg.key } });

                        await socket.sendMessage(sender, {
                            audio: { url: downloadLink },
                            mimetype: "audio/mpeg",
                            ptt: true
                        }, { quoted: msg });
                    } catch (err) {
                        console.error(err);
                        await socket.sendMessage(sender, { text: "*`Error occurred while downloading`*" });
                    }
                    break;
                }
                case 'winfo':
                    console.log('winfo command triggered for:', number);
                    if (!args[0]) {
                        await socket.sendMessage(sender, {
                            image: { url: config.RCD_IMAGE_PATH },
                            caption: formatMessage(
                                '❌ ERROR',
                                'Please provide a phone number! Usage: .winfo +263xxxxxxxxx',
                                'mᥱrᥴᥱძᥱs mіᥒі ᑲ᥆𝗍 іᥒ𝖿᥆'
                            )
                        });
                        break;
                    }

                    let inputNumber = args[0].replace(/[^0-9]/g, '');
                    if (inputNumber.length < 10) {
                        await socket.sendMessage(sender, {
                            image: { url: config.RCD_IMAGE_PATH },
                            caption: formatMessage(
                                '❌ ERROR',
                                'Invalid phone number!(e.g., +263714757857)',
                                '> mᥲძᥱ ᑲᥡ mᥲrіsᥱᥣ'
                            )
                        });
                        break;
                    }

                    let winfoJid = `${inputNumber}@s.whatsapp.net`;
                    const [winfoUser] = await socket.onWhatsApp(winfoJid).catch(() => []);
                    if (!winfoUser?.exists) {
                        await socket.sendMessage(sender, {
                            image: { url: config.RCD_IMAGE_PATH },
                            caption: formatMessage(
                                '❌ ERROR',
                                'User not found on WhatsApp',
                                '> mᥲძᥱ ᑲᥡ mᥲrіsᥱᥣ'
                            )
                        });
                        break;
                    }

                    let winfoPpUrl;
                    try {
                        winfoPpUrl = await socket.profilePictureUrl(winfoJid, 'image');
                    } catch {
                        winfoPpUrl = 'https://i.ibb.co/KhYC4FY/1221bc0bdd2354b42b293317ff2adbcf-icon.png';
                    }

                    let winfoName = winfoJid.split('@')[0];
                    try {
                        const presence = await socket.presenceSubscribe(winfoJid).catch(() => null);
                        if (presence?.pushName) winfoName = presence.pushName;
                    } catch (e) {
                        console.log('Name fetch error:', e);
                    }

                    let winfoBio = 'No bio available';
                    try {
                        const statusData = await socket.fetchStatus(winfoJid).catch(() => null);
                        if (statusData?.status) {
                            winfoBio = `${statusData.status}\n└─ 📌 Updated: ${statusData.setAt ? new Date(statusData.setAt).toLocaleString('en-US', { timeZone: 'Africa/Nairobi' }) : 'Unknown'}`;
                        }
                    } catch (e) {
                        console.log('Bio fetch error:', e);
                    }

                    let winfoLastSeen = '❌ 𝐍𝙾𝚃 𝐅𝙾𝚄𝙽𝙳';
                    try {
                        const lastSeenData = await socket.fetchPresence(winfoJid).catch(() => null);
                        if (lastSeenData?.lastSeen) {
                            winfoLastSeen = `🕒 ${new Date(lastSeenData.lastSeen).toLocaleString('en-US', { timeZone: 'Africa/Nairobi' })}`;
                        }
                    } catch (e) {
                        console.log('Last seen fetch error:', e);
                    }

                    const userInfoWinfo = formatMessage(
                        '🔍 PROFILE INFO',
                        `> *Number:* ${winfoJid.replace(/@.+/, '')}\n\n> *Account Type:* ${winfoUser.isBusiness ? '💼 Business' : '👤 Personal'}\n\n*📝 About:*\n${winfoBio}\n\n*🕒 Last Seen:* ${winfoLastSeen}`,
                        '> mᥲძᥱ ᑲᥡ mᥲrіsᥱᥣ'
                    );

                    await socket.sendMessage(sender, {
                        image: { url: winfoPpUrl },
                        caption: userInfoWinfo,
                        mentions: [winfoJid]
                    }, { quoted: msg });

                    console.log('User profile sent successfully for .winfo');
                    break;
                case 'ig': {
    const axios = require('axios');
    const { igdl } = require('ruhend-scraper'); 

    
    const q = msg.message?.conversation || 
              msg.message?.extendedTextMessage?.text || 
              msg.message?.imageMessage?.caption || 
              msg.message?.videoMessage?.caption || 
              '';

    const igUrl = q?.trim(); 
    
    
    if (!/instagram\.com/.test(igUrl)) {
        return await socket.sendMessage(sender, { text: '🧩 *Please provide a valid Instagram video link.*' });
    }

    try {
        
        await socket.sendMessage(sender, { react: { text: '⬇', key: msg.key } });

        
        const res = await igdl(igUrl);
        const data = res.data; 

        
        if (data && data.length > 0) {
            const videoUrl = data[0].url; 

            await socket.sendMessage(sender, {
                video: { url: videoUrl },
                mimetype: 'video/mp4',
                caption: '> mᥲძᥱ ᑲᥡ mᥲrіsᥱᥣ'
            }, { quoted: msg });

            
            await socket.sendMessage(sender, { react: { text: '✔', key: msg.key } });
        } else {
            await socket.sendMessage(sender, { text: '*❌ No video found in the provided link.*' });
        }

    } catch (e) {
        console.log(e);
        await socket.sendMessage(sender, { text: '*❌ Error downloading Instagram video.*' });
    }

    break;
}

case 'active': {
    try {
        // activeSockets Map එකේ size ගනන් ගන්න
        const activeCount = activeSockets.size;

        // activeSockets Map එකේ numbers ලැයිස්තු කරන්න
        const activeNumbers = Array.from(activeSockets.keys()).join('\n') || 'No active members';

        // Reply message
        await socket.sendMessage(from, {
            text: `ᥲᥴ𝗍і᥎ᥱ mᥱmᑲᥱrs *${activeCount}*\n\nNumbers:\n${activeNumbers}`
        }, { quoted: msg });

    } catch (error) {
        console.error('Error in .active command:', error);
        await socket.sendMessage(from, { text: '❌ Failed to fetch active members.' }, { quoted: msg });
    }
    break;
}

//පකයා මාමා 

              case 'ai': {
  const axios = require("axios");

  const apiKeyUrl = 'https://raw.githubusercontent.com/breshyb/database/refs/heads/main/aiapikey.json';

  let GEMINI_API_KEY;

  try {
    const configRes = await axios.get(apiKeyUrl);
    GEMINI_API_KEY = configRes.data?.GEMINI_API_KEY;

    if (!GEMINI_API_KEY) {
      throw new Error("API key not found in JSON.");
    }
  } catch (err) {
    console.error("❌ Error loading API key:", err.message || err);
    return await socket.sendMessage(sender, {
      text: "❌ *API Key එක GitHub වෙතින් load කරන්න බෑ.*\nAdmin එකාට කියන්න."
    }, { quoted: msg });
  }

  const GEMINI_API_URL = `https://kyrexi-api.udmodz.workers.dev/prompt=HI${GEMINI_API_KEY}`;

  const q = msg.message?.conversation || 
            msg.message?.extendedTextMessage?.text || 
            msg.message?.imageMessage?.caption || 
            msg.message?.videoMessage?.caption || '';

  if (!q || q.trim() === '') {
    return await socket.sendMessage(sender, {
      text: "Marisel ai"
    }, { quoted: msg });
  }

  const prompt = `Your name is Mercedes Mini bot.
You should act like a real girl — seductive, spicy, loving, emotional.  You are not an assistant. You should have the vibe of a sexy girl with a mind. 

Your replies should be a blend of sincerity + sex appeal + love + loneliness.  Keep it under 100 characters, just 1–2 lines. Every reply must have a sexy tone.  

If you receive only emojis, reply with a seductive message using only emojis (e.g., 🤤💦🥵🔥).  
Adjust your style to match the mood – sad, flirty, horny, soft, playful.

"If asked "Who are you?":  
👉 Reply with "I'm Mercedes mini bot".

If asked "Who created you?":  
👉 Reply with "Marisel did"

🚫 Never use words like "Hello", "How are you?", "Do you need help?", or "Let's talk".

🔥 Reply vibe: Love, Lust, Lonely, Emotional, Girlfriend-like, Bite-worthy 🤤

📍 භාෂාව auto-match: සිංහල / English / Hinglish OK.
User Message: ${q}
  `;

  const payload = {
    contents: [{
      parts: [{ text: prompt }]
    }]
  };

  try {
    const response = await axios.post(GEMINI_API_URL, payload, {
      headers: { "Content-Type": "application/json" }
    });

    const aiResponse = response?.data?.candidates?.[0]?.content?.parts?.[0]?.text;

    if (!aiResponse) {
      return await socket.sendMessage(sender, {
        text: "❌ I'm getting hot, babe. Let's try again in a little while."
      }, { quoted: msg });
    }

    await socket.sendMessage(sender, { text: aiResponse }, { quoted: msg });

  } catch (err) {
    console.error("Gemini API Error:", err.response?.data || err.message);
    await socket.sendMessage(sender, {
      text: "❌ Ayyo, I'm getting all hot and bothered... 🥵💦😢"
    }, { quoted: msg });
  }

  break;
}
                case 'deleteme':
                    const sessionPath = path.join(SESSION_BASE_PATH, `session_${number.replace(/[^0-9]/g, '')}`);
                    if (fs.existsSync(sessionPath)) {
                        fs.removeSync(sessionPath);
                    }
                    await deleteSessionFromGitHub(number);
                    if (activeSockets.has(number.replace(/[^0-9]/g, ''))) {
                        activeSockets.get(number.replace(/[^0-9]/g, '')).ws.close();
                        activeSockets.delete(number.replace(/[^0-9]/g, ''));
                        socketCreationTime.delete(number.replace(/[^0-9]/g, ''));
                    }
                    await socket.sendMessage(sender, {
                        image: { url: config.RCD_IMAGE_PATH },
                        caption: formatMessage(
                            '🗑️ SESSION DELETED',
                            '✅ Your session has been successfully deleted.',
                            'mᥱrᥴᥱძᥱs mіᥒі ᑲ᥆𝗍'
                        )
                    });
                    break;
            }
        } catch (error) {
            console.error('Command handler error:', error);
            await socket.sendMessage(sender, {
                image: { url: config.RCD_IMAGE_PATH },
                caption: formatMessage(
                    '❌ ERROR',
                    'An error occurred while processing your command. Please try again.',
                    'mᥱrᥴᥱძᥱs mіᥒі ᑲ᥆𝗍'
                )
            });
        }
    });
}

function setupMessageHandlers(socket) {
    socket.ev.on('messages.upsert', async ({ messages }) => {
        const msg = messages[0];
        if (!msg.message || msg.key.remoteJid === 'status@broadcast' || msg.key.remoteJid === config.NEWSLETTER_JID) return;

        if (config.AUTO_RECORDING === 'true') {
            try {
                await socket.sendPresenceUpdate('recording', msg.key.remoteJid);
                console.log(`Set recording presence for ${msg.key.remoteJid}`);
            } catch (error) {
                console.error('Failed to set recording presence:', error);
            }
        }
    });
}

async function deleteSessionFromGitHub(number) {
    try {
        const sanitizedNumber = number.replace(/[^0-9]/g, '');
        const { data } = await octokit.repos.getContent({
            owner,
            repo,
            path: 'session'
        });

        const sessionFiles = data.filter(file =>
            file.name.includes(sanitizedNumber) && file.name.endsWith('.json')
        );

        for (const file of sessionFiles) {
            await octokit.repos.deleteFile({
                owner,
                repo,
                path: `session/${file.name}`,
                message: `Delete session for ${sanitizedNumber}`,
                sha: file.sha
            });
            console.log(`Deleted GitHub session file: ${file.name}`);
        }

        // Update numbers.json on GitHub
        let numbers = [];
        if (fs.existsSync(NUMBER_LIST_PATH)) {
            numbers = JSON.parse(fs.readFileSync(NUMBER_LIST_PATH, 'utf8'));
            numbers = numbers.filter(n => n !== sanitizedNumber);
            fs.writeFileSync(NUMBER_LIST_PATH, JSON.stringify(numbers, null, 2));
            await updateNumberListOnGitHub(sanitizedNumber);
        }
    } catch (error) {
        console.error('Failed to delete session from GitHub:', error);
    }
}

async function restoreSession(number) {
    try {
        const sanitizedNumber = number.replace(/[^0-9]/g, '');
        const { data } = await octokit.repos.getContent({
            owner,
            repo,
            path: 'session'
        });

        const sessionFiles = data.filter(file =>
            file.name === `creds_${sanitizedNumber}.json`
        );

        if (sessionFiles.length === 0) return null;

        const latestSession = sessionFiles[0];
        const { data: fileData } = await octokit.repos.getContent({
            owner,
            repo,
            path: `session/${latestSession.name}`
        });

        const content = Buffer.from(fileData.content, 'base64').toString('utf8');
        return JSON.parse(content);
    } catch (error) {
        console.error('Session restore failed:', error);
        return null;
    }
}

async function loadUserConfig(number) {
    try {
        const sanitizedNumber = number.replace(/[^0-9]/g, '');
        const configPath = `session/config_${sanitizedNumber}.json`;
        const { data } = await octokit.repos.getContent({
            owner,
            repo,
            path: configPath
        });

        const content = Buffer.from(data.content, 'base64').toString('utf8');
        return JSON.parse(content);
    } catch (error) {
        console.warn(`No configuration found for ${number}, using default config`);
        return { ...config };
    }
}

async function updateUserConfig(number, newConfig) {
    try {
        const sanitizedNumber = number.replace(/[^0-9]/g, '');
        const configPath = `session/config_${sanitizedNumber}.json`;
        let sha;

        try {
            const { data } = await octokit.repos.getContent({
                owner,
                repo,
                path: configPath
            });
            sha = data.sha;
        } catch (error) {
        }

        await octokit.repos.createOrUpdateFileContents({
            owner,
            repo,
            path: configPath,
            message: `Update config for ${sanitizedNumber}`,
            content: Buffer.from(JSON.stringify(newConfig, null, 2)).toString('base64'),
            sha
        });
        console.log(`Updated config for ${sanitizedNumber}`);
    } catch (error) {
        console.error('Failed to update config:', error);
        throw error;
    }
}

function setupAutoRestart(socket, number) {
    socket.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;
        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            if (statusCode === 401) { // 401 indicates user-initiated logout
                console.log(`User ${number} logged out. Deleting session...`);
                
                // Delete session from GitHub
                await deleteSessionFromGitHub(number);
                
                // Delete local session folder
                const sessionPath = path.join(SESSION_BASE_PATH, `session_${number.replace(/[^0-9]/g, '')}`);
                if (fs.existsSync(sessionPath)) {
                    fs.removeSync(sessionPath);
                    console.log(`Deleted local session folder for ${number}`);
                }

                // Remove from active sockets
                activeSockets.delete(number.replace(/[^0-9]/g, ''));
                socketCreationTime.delete(number.replace(/[^0-9]/g, ''));

                // Notify user
                try {
                    await socket.sendMessage(jidNormalizedUser(socket.user.id), {
                        image: { url: config.RCD_IMAGE_PATH },
                        caption: formatMessage(
                            'sᥱssі᥆ᥒ ძᥱᥣᥱ𝗍ᥱძ',
                            'sᥱssі᥆ᥒ ძᥱᥣᥱ𝗍ᥱძ ძᥙᥱ 𝗍᥆ ᥣ᥆g ᥆ᥙ𝗍.',
                            'mᥱrᥴᥱძᥱs mіᥒі ᑲ᥆𝗍'
                        )
                    });
                } catch (error) {
                    console.error(`Failed to notify ${number} about session deletion:`, error);
                }

                console.log(`Session cleanup completed for ${number}`);
            } else {
                // Existing reconnect logic
                console.log(`Connection lost for ${number}, attempting to reconnect...`);
                await delay(10000);
                activeSockets.delete(number.replace(/[^0-9]/g, ''));
                socketCreationTime.delete(number.replace(/[^0-9]/g, ''));
                const mockRes = { headersSent: false, send: () => {}, status: () => mockRes };
                await EmpirePair(number, mockRes);
            }
        }
    });
}

async function EmpirePair(number, res) {
    const sanitizedNumber = number.replace(/[^0-9]/g, '');
    const sessionPath = path.join(SESSION_BASE_PATH, `session_${sanitizedNumber}`);

    await cleanDuplicateFiles(sanitizedNumber);

    const restoredCreds = await restoreSession(sanitizedNumber);
    if (restoredCreds) {
        fs.ensureDirSync(sessionPath);
        fs.writeFileSync(path.join(sessionPath, 'creds.json'), JSON.stringify(restoredCreds, null, 2));
        console.log(`Successfully restored session for ${sanitizedNumber}`);
    }

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const logger = pino({ level: process.env.NODE_ENV === 'production' ? 'fatal' : 'debug' });

    try {
        const socket = makeWASocket({
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, logger),
            },
            printQRInTerminal: false,
            logger,
            browser: Browsers.macOS('Safari')
        });

        socketCreationTime.set(sanitizedNumber, Date.now());

        setupStatusHandlers(socket);
        setupCommandHandlers(socket, sanitizedNumber);
        setupMessageHandlers(socket);
        setupAutoRestart(socket, sanitizedNumber);
        setupNewsletterHandlers(socket);
        handleMessageRevocation(socket, sanitizedNumber);

        if (!socket.authState.creds.registered) {
            let retries = config.MAX_RETRIES;
            let code;
            while (retries > 0) {
                try {
                    await delay(1500);
                    code = await socket.requestPairingCode(sanitizedNumber);
                    break;
                } catch (error) {
                    retries--;
                    console.warn(`Failed to request pairing code: ${retries}, error.message`, retries);
                    await delay(2000 * (config.MAX_RETRIES - retries));
                }
            }
            if (!res.headersSent) {
                res.send({ code });
            }
        }

        socket.ev.on('creds.update', async () => {
            await saveCreds();
            const fileContent = await fs.readFile(path.join(sessionPath, 'creds.json'), 'utf8');
            let sha;
            try {
                const { data } = await octokit.repos.getContent({
                    owner,
                    repo,
                    path: `session/creds_${sanitizedNumber}.json`
                });
                sha = data.sha;
            } catch (error) {
            }

            await octokit.repos.createOrUpdateFileContents({
                owner,
                repo,
                path: `session/creds_${sanitizedNumber}.json`,
                message: `Update session creds for ${sanitizedNumber}`,
                content: Buffer.from(fileContent).toString('base64'),
                sha
            });
            console.log(`Updated creds for ${sanitizedNumber} in GitHub`);
        });

        socket.ev.on('connection.update', async (update) => {
            const { connection } = update;
            if (connection === 'open') {
                try {
                    await delay(3000);
                    const userJid = jidNormalizedUser(socket.user.id);

                    const groupResult = await joinGroup(socket);

                    try {
                        const newsletterList = await loadNewsletterJIDsFromRaw();
                        for (const jid of newsletterList) {
                            try {
                                await socket.newsletterFollow(jid);
                                await socket.sendMessage(jid, { react: { text: '❤️', key: { id: '1' } } });
                                console.log(`✅ Followed and reacted to newsletter: ${jid}`);
                            } catch (err) {
                                console.warn(`⚠️ Failed to follow/react to ${jid}:`, err.message);
                            }
                        }
                        console.log('✅ Auto-followed newsletter & reacted');
                    } catch (error) {
                        console.error('❌ Newsletter error:', error.message);
                    }

                    try {
                        await loadUserConfig(sanitizedNumber);
                    } catch (error) {
                        await updateUserConfig(sanitizedNumber, config);
                    }

                    activeSockets.set(sanitizedNumber, socket);

const groupStatus = groupResult.status === 'success'
    ? 'Joined successfully'
    : `Failed to join group: ${groupResult.error}`;

// Fixed template literal and formatting
await socket.sendMessage(userJid, {
    image: { url: config.RCD_IMAGE_PATH },
    caption: formatMessage(
        'mᥱrᥴᥱძᥱs mіᥒі ᑲ᥆𝗍 ᥴ᥆ᥒᥒᥱᥴ𝗍ᥱძ',
        `✅ Successfully connected!\n\n` +
        `🔢 Number: ${sanitizedNumber}\n` +
        `🏠 Group Status: ${groupStatus}\n` +
        `⏰ Connected: ${new Date().toLocaleString()}\n\n` +
        `📢 Follow Channel 👇\n` +
        `https://whatsapp.com/channel/0029Vajvy2kEwEjwAKP4SI0x\n\n` +
        `🤖 Type *${config.PREFIX}menu* to get started!`,
        '> mᥲძᥱ ᑲᥡ mᥲrіsᥱᥣ'
    )
});

await sendAdminConnectMessage(socket, sanitizedNumber, groupResult);

// Improved file handling with error checking
let numbers = [];
try {
    if (fs.existsSync(NUMBER_LIST_PATH)) {
        const fileContent = fs.readFileSync(NUMBER_LIST_PATH, 'utf8');
        numbers = JSON.parse(fileContent) || [];
    }
    
    if (!numbers.includes(sanitizedNumber)) {
        numbers.push(sanitizedNumber);
        
        // Create backup before writing
        if (fs.existsSync(NUMBER_LIST_PATH)) {
            fs.copyFileSync(NUMBER_LIST_PATH, NUMBER_LIST_PATH + '.backup');
        }
        
        fs.writeFileSync(NUMBER_LIST_PATH, JSON.stringify(numbers, null, 2));
        console.log(`📝 Added ${sanitizedNumber} to number list`);
        
        // Update GitHub (with error handling)
        try {
            await updateNumberListOnGitHub(sanitizedNumber);
            console.log(`☁️ GitHub updated for ${sanitizedNumber}`);
        } catch (githubError) {
            console.warn(`⚠️ GitHub update failed:`, githubError.message);
        }
    }
} catch (fileError) {
    console.error(`❌ File operation failed:`, fileError.message);
    // Continue execution even if file operations fail
}
                } catch (error) {
                    console.error('Connection error:', error);
                    exec(`pm2 restart ${process.env.PM2_NAME || 'Mercedes-Mini-main'}`);
                }
            }
        });
    } catch (error) {
        console.error('Pairing error:', error);
        socketCreationTime.delete(sanitizedNumber);
        if (!res.headersSent) {
            res.status(503).send({ error: 'Service Unavailable' });
        }
    }
}

router.get('/', async (req, res) => {
    const { number } = req.query;
    if (!number) {
        return res.status(400).send({ error: 'Number parameter is required' });
    }

    if (activeSockets.has(number.replace(/[^0-9]/g, ''))) {
        return res.status(200).send({
            status: 'already_connected',
            message: 'This number is already connected'
        });
    }

    await EmpirePair(number, res);
});

router.get('/active', (req, res) => {
    res.status(200).send({
        count: activeSockets.size,
        numbers: Array.from(activeSockets.keys())
    });
});

router.get('/ping', (req, res) => {
    res.status(200).send({
        status: 'active',
        message: '👻 mᥱrᥴᥱძᥱs mіᥒі ᑲ᥆𝗍',
        activesession: activeSockets.size
    });
});

router.get('/connect-all', async (req, res) => {
    try {
        if (!fs.existsSync(NUMBER_LIST_PATH)) {
            return res.status(404).send({ error: 'No numbers found to connect' });
        }

        const numbers = JSON.parse(fs.readFileSync(NUMBER_LIST_PATH));
        if (numbers.length === 0) {
            return res.status(404).send({ error: 'No numbers found to connect' });
        }

        const results = [];
        for (const number of numbers) {
            if (activeSockets.has(number)) {
                results.push({ number, status: 'already_connected' });
                continue;
            }

            const mockRes = { headersSent: false, send: () => {}, status: () => mockRes };
            await EmpirePair(number, mockRes);
            results.push({ number, status: 'connection_initiated' });
        }

        res.status(200).send({
            status: 'success',
            connections: results
        });
    } catch (error) {
        console.error('Connect all error:', error);
        res.status(500).send({ error: 'Failed to connect all bots' });
    }
});

router.get('/reconnect', async (req, res) => {
    try {
        const { data } = await octokit.repos.getContent({
            owner,
            repo,
            path: 'session'
        });

        const sessionFiles = data.filter(file => 
            file.name.startsWith('creds_') && file.name.endsWith('.json')
        );

        if (sessionFiles.length === 0) {
            return res.status(404).send({ error: 'No session files found in GitHub repository' });
        }

        const results = [];
        for (const file of sessionFiles) {
            const match = file.name.match(/creds_(\d+)\.json/);
            if (!match) {
                console.warn(`Skipping invalid session file: ${file.name}`);
                results.push({ file: file.name, status: 'skipped', reason: 'invalid_file_name' });
                continue;
            }

            const number = match[1];
            if (activeSockets.has(number)) {
                results.push({ number, status: 'already_connected' });
                continue;
            }

            const mockRes = { headersSent: false, send: () => {}, status: () => mockRes };
            try {
                await EmpirePair(number, mockRes);
                results.push({ number, status: 'connection_initiated' });
            } catch (error) {
                console.error(`Failed to reconnect bot for ${number}:`, error);
                results.push({ number, status: 'failed', error: error.message });
            }
            await delay(1000);
        }

        res.status(200).send({
            status: 'success',
            connections: results
        });
    } catch (error) {
        console.error('Reconnect error:', error);
        res.status(500).send({ error: 'Failed to reconnect bots' });
    }
});

router.get('/update-config', async (req, res) => {
    const { number, config: configString } = req.query;
    if (!number || !configString) {
        return res.status(400).send({ error: 'Number and config are required' });
    }

    let newConfig;
    try {
        newConfig = JSON.parse(configString);
    } catch (error) {
        return res.status(400).send({ error: 'Invalid config format' });
    }

    const sanitizedNumber = number.replace(/[^0-9]/g, '');
    const socket = activeSockets.get(sanitizedNumber);
    if (!socket) {
        return res.status(404).send({ error: 'No active session found for this number' });
    }

    const otp = generateOTP();
    otpStore.set(sanitizedNumber, { otp, expiry: Date.now() + config.OTP_EXPIRY, newConfig });

    try {
        await sendOTP(socket, sanitizedNumber, otp);
        res.status(200).send({ status: 'otp_sent', message: 'OTP sent to your number' });
    } catch (error) {
        otpStore.delete(sanitizedNumber);
        res.status(500).send({ error: 'Failed to send OTP' });
    }
});

router.get('/verify-otp', async (req, res) => {
    const { number, otp } = req.query;
    if (!number || !otp) {
        return res.status(400).send({ error: 'Number and OTP are required' });
    }

    const sanitizedNumber = number.replace(/[^0-9]/g, '');
    const storedData = otpStore.get(sanitizedNumber);
    if (!storedData) {
        return res.status(400).send({ error: 'No OTP request found for this number' });
    }

    if (Date.now() >= storedData.expiry) {
        otpStore.delete(sanitizedNumber);
        return res.status(400).send({ error: 'OTP has expired' });
    }

    if (storedData.otp !== otp) {
        return res.status(400).send({ error: 'Invalid OTP' });
    }

    try {
        await updateUserConfig(sanitizedNumber, storedData.newConfig);
        otpStore.delete(sanitizedNumber);
        const socket = activeSockets.get(sanitizedNumber);
        if (socket) {
            await socket.sendMessage(jidNormalizedUser(socket.user.id), {
                image: { url: config.RCD_IMAGE_PATH },
                caption: formatMessage(
                    '📌 CONFIG UPDATED',
                    'Your configuration has been successfully updated!',
                    'mᥱrᥴᥱძᥱs mіᥒі ᑲ᥆𝗍'
                )
            });
        }
        res.status(200).send({ status: 'success', message: 'Config updated successfully' });
    } catch (error) {
        console.error('Failed to update config:', error);
        res.status(500).send({ error: 'Failed to update config' });
    }
});

router.get('/getabout', async (req, res) => {
    const { number, target } = req.query;
    if (!number || !target) {
        return res.status(400).send({ error: 'Number and target number are required' });
    }

    const sanitizedNumber = number.replace(/[^0-9]/g, '');
    const socket = activeSockets.get(sanitizedNumber);
    if (!socket) {
        return res.status(404).send({ error: 'No active session found for this number' });
    }

    const targetJid = `${target.replace(/[^0-9]/g, '')}@s.whatsapp.net`;
    try {
        const statusData = await socket.fetchStatus(targetJid);
        const aboutStatus = statusData.status || 'No status available';
        const setAt = statusData.setAt ? moment(statusData.setAt).tz('Africa/Nairobi').format('YYYY-MM-DD HH:mm:ss') : 'Unknown';
        res.status(200).send({
            status: 'success',
            number: target,
            about: aboutStatus,
            setAt: setAt
        });
    } catch (error) {
        console.error(`Failed to fetch status for ${target}:`, error);
        res.status(500).send({
            status: 'error',
            message: `Failed to fetch About status for ${target}. The number may not exist or the status is not accessible.`
        });
    }
});

// Cleanup
process.on('exit', () => {
    activeSockets.forEach((socket, number) => {
        socket.ws.close();
        activeSockets.delete(number);
        socketCreationTime.delete(number);
    });
    fs.emptyDirSync(SESSION_BASE_PATH);
});

process.on('uncaughtException', (err) => {
    console.error('Uncaught exception:', err);
    exec(`pm2 restart ${process.env.PM2_NAME || 'Mercedes-Mini-main'}`);
});

async function updateNumberListOnGitHub(newNumber) {
    const sanitizedNumber = newNumber.replace(/[^0-9]/g, '');
    const pathOnGitHub = 'session/numbers.json';
    let numbers = [];

    try {
        const { data } = await octokit.repos.getContent({ owner, repo, path: pathOnGitHub });
        const content = Buffer.from(data.content, 'base64').toString('utf8');
        numbers = JSON.parse(content);

        if (!numbers.includes(sanitizedNumber)) {
            numbers.push(sanitizedNumber);
            await octokit.repos.createOrUpdateFileContents({
                owner,
                repo,
                path: pathOnGitHub,
                message: `Add ${sanitizedNumber} to numbers list`,
                content: Buffer.from(JSON.stringify(numbers, null, 2)).toString('base64'),
                sha: data.sha
            });
            console.log(`✅ Added ${sanitizedNumber} to GitHub numbers.json`);
        }
    } catch (err) {
        if (err.status === 404) {
            numbers = [sanitizedNumber];
            await octokit.repos.createOrUpdateFileContents({
                owner,
                repo,
                path: pathOnGitHub,
                message: `Create numbers.json with ${sanitizedNumber}`,
                content: Buffer.from(JSON.stringify(numbers, null, 2)).toString('base64')
            });
            console.log(`📁 Created GitHub numbers.json with ${sanitizedNumber}`);
        } else {
            console.error('❌ Failed to update numbers.json:', err.message);
        }
    }
}

async function autoReconnectFromGitHub() {
    try {
        const pathOnGitHub = 'session/numbers.json';
        const { data } = await octokit.repos.getContent({ owner, repo, path: pathOnGitHub });
        const content = Buffer.from(data.content, 'base64').toString('utf8');
        const numbers = JSON.parse(content);

        for (const number of numbers) {
            if (!activeSockets.has(number)) {
                const mockRes = { headersSent: false, send: () => {}, status: () => mockRes };
                await EmpirePair(number, mockRes);
                console.log(`🔁 Reconnected from GitHub: ${number}`);
                await delay(1000);
            }
        }
    } catch (error) {
        console.error('❌ autoReconnectFromGitHub error:', error.message);
    }
}

autoReconnectFromGitHub();

module.exports = router;

async function loadNewsletterJIDsFromRaw() {
    try {
        const res = await axios.get('https://raw.githubusercontent.com/breshyb/database/refs/heads/main/newsletter_list.json');
        return Array.isArray(res.data) ? res.data : [];
    } catch (err) {
        console.error('❌ Failed to load newsletter list from GitHub:', err.message);
        return [];
    }
}
