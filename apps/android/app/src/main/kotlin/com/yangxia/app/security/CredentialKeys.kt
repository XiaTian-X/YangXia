package com.yangxia.app.security

import android.os.Build
import android.security.KeyStoreException
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyStore
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal interface CredentialKeys {
    fun existing(): SecretKey?
    fun create(): SecretKey
}

internal object AndroidCredentialKeys : CredentialKeys {
    private const val PROVIDER = "AndroidKeyStore"
    private const val ALIAS = "yangxia_auth_token_aes_gcm_v1"

    override fun existing(): SecretKey? {
        val ks = KeyStore.getInstance(PROVIDER).apply { load(null) }
        return ks.getKey(ALIAS, null) as SecretKey?
    }

    override fun create(): SecretKey {
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER)
        gen.init(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build())
        return gen.generateKey()
    }
}

// ProviderException 等包装错误只看系统给出的重试策略，不按厂商文案或错误编号推断。
internal fun Exception.credentialProblem(message: String): CredentialProblem {
    val retryable = when {
        this is CredentialException -> problem.retryable
        Build.VERSION.SDK_INT >= 33 -> {
            val error = generateSequence<Throwable>(this) { it.cause }.take(16)
                .filterIsInstance<KeyStoreException>().firstOrNull()
            error != null && error.isTransientFailure &&
                error.retryPolicy == KeyStoreException.RETRY_WITH_EXPONENTIAL_BACKOFF
        }
        else -> false
    }
    return CredentialProblem(message, retryable)
}

// 延用原来的 Base64(IV):Base64(密文和认证标签)。最低 API 26 也有 java.util.Base64。
internal fun SecretKey.encryptToken(plain: String): String {
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, this)
    val iv = cipher.iv
    val ct = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
    val encoder = Base64.getEncoder()
    return encoder.encodeToString(iv) + ":" + encoder.encodeToString(ct)
}

internal fun SecretKey.decryptToken(blob: String): String {
    val parts = blob.split(":", limit = 2)
    require(parts.size == 2)
    val decoder = Base64.getDecoder()
    val iv = decoder.decode(parts[0])
    val ct = decoder.decode(parts[1])
    require(iv.isNotEmpty() && ct.size > 16)
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.DECRYPT_MODE, this, GCMParameterSpec(128, iv))
    return String(cipher.doFinal(ct), Charsets.UTF_8)
}
