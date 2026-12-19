package com.yangxia.app.storage

import androidx.room.*
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase
import kotlinx.coroutines.flow.Flow

/** state 是服务端在 version 时的限制。读时叠加待传事件，不保存自查逐题答案。 */
@Entity(tableName = "day_cache")
data class DayCache(
    @PrimaryKey val profileId: String,
    val owner: String,
    val timezone: String,
    val syncedAt: Long,
    val elapsedAtSync: Long,
    val version: Int,
    val spec: String,
    val state: String,
    val blocked: String?,
    val deviceZone: String = java.time.ZoneId.systemDefault().id,
    val restoreGuard: String = "[]",
)

@Entity(tableName = "pending_day")
data class PendingDay(
    @PrimaryKey val id: String,
    val profileId: String,
    val owner: String,
    val event: String,
    val createdAt: Long,
    // 仅已经在本机执行的事实可按迟到记录补交。实时申请被明确拒绝时禁止改成离线。
    val offline: Boolean,
)

/** 已申请但播放尚未启动。重试原编号，真正交给播放器时消费。 */
@Entity(tableName = "start_ticket", primaryKeys = ["profileId", "owner"])
data class StartTicket(val profileId: String, val owner: String, val event: String)

/** 换身份时只为原身份留存尚待对账的限制。另一身份只能看到需要回原身份同步的提示。 */
@Entity(tableName = "day_holds", primaryKeys = ["owner","profileId"])
data class DayHold(
    val owner: String, val profileId: String, val version: Int, val timezone: String,
    val state: String, val guard: String,
)

@Dao
interface DayDao {
    @Query("SELECT * FROM day_cache")
    suspend fun caches(): List<DayCache>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun hold(value: DayHold)

    @Query("SELECT * FROM day_holds WHERE profileId=:id")
    suspend fun holds(id: String): List<DayHold>

    @Query("DELETE FROM day_holds WHERE owner=:owner AND profileId=:id")
    suspend fun release(owner: String, id: String)

    @Query("DELETE FROM day_holds")
    suspend fun clearHolds()


    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun reserve(ticket: StartTicket)

    @Query("SELECT * FROM start_ticket WHERE profileId=:id AND owner=:owner")
    suspend fun ticket(id: String, owner: String): StartTicket?

    @Query("SELECT * FROM start_ticket WHERE profileId=:id")
    fun observeTickets(id: String): Flow<List<StartTicket>>

    @Query("DELETE FROM start_ticket WHERE profileId=:id AND owner=:owner")
    suspend fun cancel(id: String, owner: String)

    @Query("DELETE FROM start_ticket")
    suspend fun clearTickets()

    @Query("UPDATE pending_day SET owner=:next WHERE owner=:old AND profileId=:id")
    suspend fun migrateEvents(id: String, old: String, next: String)

    @Query("UPDATE start_ticket SET owner=:next WHERE owner=:old AND profileId=:id")
    suspend fun migrateTicket(id: String, old: String, next: String)

    @Query("UPDATE day_holds SET owner=:next WHERE owner=:old AND profileId=:id")
    suspend fun migrateHold(id: String, old: String, next: String)

    @Query("UPDATE day_cache SET owner=:next, blocked=:reason WHERE owner=:old AND profileId=:id")
    suspend fun migrateCache(id: String, old: String, next: String, reason: String)

    @Query("SELECT * FROM day_cache WHERE profileId=:id")
    suspend fun cache(id: String): DayCache?

    @Query("SELECT * FROM day_cache WHERE profileId=:id")
    fun observe(id: String): Flow<DayCache?>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun store(value: DayCache)

    @Query("UPDATE day_cache SET blocked=:why WHERE profileId=:id")
    suspend fun block(id: String, why: String)

    @Query("DELETE FROM day_cache WHERE profileId NOT IN (:keepIds)")
    suspend fun prune(keepIds: List<String>)

    @Query("DELETE FROM day_cache")
    suspend fun clearCache()

    @Insert
    suspend fun add(value: PendingDay)

    @Query("SELECT owner FROM pending_day WHERE profileId=:id UNION SELECT owner FROM pending_sessions WHERE profileId=:id")
    suspend fun pendingOwners(id: String): List<String>

    @Query("SELECT * FROM pending_day WHERE owner=:owner ORDER BY createdAt, rowid")
    suspend fun list(owner: String): List<PendingDay>

    @Query("SELECT * FROM pending_day WHERE profileId=:id ORDER BY createdAt, rowid")
    fun observePending(id: String): Flow<List<PendingDay>>

    @Query("UPDATE pending_day SET offline=1 WHERE id=:id")
    suspend fun markOffline(id: String): Int

    @Query("DELETE FROM pending_day WHERE id=:id")
    suspend fun remove(id: String)

    @Query("SELECT COUNT(*) FROM pending_day")
    fun count(): Flow<Int>

    @Query("SELECT COUNT(*) FROM pending_day WHERE profileId=:id AND owner=:owner")
    fun countMine(id: String, owner: String): Flow<Int>

    @Query("DELETE FROM pending_day")
    suspend fun clearAll()
}

/** 旧版没有 H3、自查和开练事件。旧可练缓存须重取，作废历史和待传练习保留。 */
val MIGRATION_2_3 = object : Migration(2, 3) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("DELETE FROM cached_courses WHERE status='active'")
        db.execSQL("ALTER TABLE cached_courses ADD COLUMN batchId TEXT NOT NULL DEFAULT ''")
        db.execSQL("ALTER TABLE cached_courses ADD COLUMN variant TEXT NOT NULL DEFAULT ''")
        db.execSQL("ALTER TABLE pending_sessions ADD COLUMN owner TEXT NOT NULL DEFAULT ''")
        db.execSQL("ALTER TABLE pending_sessions ADD COLUMN startEventId TEXT")
        db.execSQL("ALTER TABLE pending_sessions ADD COLUMN completed INTEGER")
        db.execSQL("CREATE TABLE day_holds (owner TEXT NOT NULL, profileId TEXT NOT NULL, version INTEGER NOT NULL, timezone TEXT NOT NULL, state TEXT NOT NULL, guard TEXT NOT NULL, PRIMARY KEY(owner, profileId))")
        db.execSQL("CREATE TABLE start_ticket (profileId TEXT NOT NULL PRIMARY KEY, owner TEXT NOT NULL, event TEXT NOT NULL)")
        db.execSQL("CREATE TABLE day_cache (profileId TEXT NOT NULL PRIMARY KEY, owner TEXT NOT NULL, timezone TEXT NOT NULL, syncedAt INTEGER NOT NULL, elapsedAtSync INTEGER NOT NULL, version INTEGER NOT NULL, spec TEXT NOT NULL, state TEXT NOT NULL, blocked TEXT, deviceZone TEXT NOT NULL, restoreGuard TEXT NOT NULL)")
        db.execSQL("CREATE TABLE pending_day (id TEXT NOT NULL PRIMARY KEY, profileId TEXT NOT NULL, owner TEXT NOT NULL, event TEXT NOT NULL, createdAt INTEGER NOT NULL, offline INTEGER NOT NULL)")
    }
}

/** 旧课没有逐次器材检查。只清可播放副本，保留限制、预约、待传内容和作废历史。 */
val MIGRATION_3_4 = object : Migration(3, 4) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("DELETE FROM cached_courses WHERE status='active'")
        db.execSQL("UPDATE day_cache SET blocked='升级后请先联网同步，再核对今天的安排'")
    }
}


// 预约属于当时的身份。切号后重试仍须使用原编号，不能覆盖另一身份的预约。
val MIGRATION_4_5 = object : Migration(4, 5) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("ALTER TABLE start_ticket RENAME TO previous_ticket")
        db.execSQL("CREATE TABLE start_ticket (profileId TEXT NOT NULL, owner TEXT NOT NULL, event TEXT NOT NULL, PRIMARY KEY(profileId,owner))")
        db.execSQL("INSERT INTO start_ticket SELECT profileId,owner,event FROM previous_ticket")
        db.execSQL("DROP TABLE previous_ticket")
        db.execSQL("UPDATE day_cache SET blocked='升级后请先联网核对身份和档案授权'")
    }
}
