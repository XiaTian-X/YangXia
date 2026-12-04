package com.yangxia.app.storage

import android.content.Context
import androidx.room.ColumnInfo
import androidx.room.Dao
import androidx.room.Database
import androidx.room.Entity
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase
import kotlinx.coroutines.flow.Flow

@Entity(tableName = "cached_profiles")
data class CachedProfileEntity(
    @PrimaryKey val profileId: String,
    val code: String,
    val age: String,
    val product: String,
    val supportedForWorkout: Boolean,
    val hasConflict: Boolean,
    val conflictMessage: String?,
    val playbackJson: String?,
    val updatedAt: String,
    /** 阶段 9：现在这一周是培训期的哪一段、第几周、第几遍；用完次数以后保留提示的周 afterMax。数据库版本 2 加的列。 */
    val trainingSegment: Int? = null,
    val trainingWeek: Int? = null,
    val trainingAttempt: Int? = null,
    @ColumnInfo(defaultValue = "0") val trainingAfterMax: Boolean = false,
)

@Entity(tableName = "cached_courses")
data class CachedCourseEntity(
    @PrimaryKey val courseRecordId: String,
    val profileId: String,
    val courseId: String,
    val courseName: String,
    val segment: Int,
    val week: Int,
    val day: String,
    val half: Boolean,
    val snapshotHash: String,
    val envelopeJson: String,
    val precomputedPlanJson: String?,
    val status: String, // "active" | "invalidated"
    val invalidatedReason: String?,
    val updatedAt: String,
    /** 阶段 9：一天拆成几部分时第几部分、一共几部分（不拆的 1 / 1）。数据库版本 2 加的列。 */
    @ColumnInfo(defaultValue = "1") val part: Int = 1,
    @ColumnInfo(defaultValue = "1") val parts: Int = 1,
    @ColumnInfo(defaultValue = "''") val batchId: String = "",
    @ColumnInfo(defaultValue = "''") val variant: String = "",
)

@Entity(tableName = "cached_motions")
data class CachedMotionEntity(
    @PrimaryKey val clipId: String,
    val hash: String,
    val jsonContent: String,
    val lastUsedAt: Long,
)

@Entity(tableName = "pending_sessions")
data class PendingSessionEntity(
    @PrimaryKey val idempotencyKey: String,
    val profileId: String,
    val courseRecordId: String?,
    val courseId: String,
    val courseSnapshotHash: String?,
    val startedAt: String,
    val sessionJson: String,
    val lastErrorCode: String?,
    val lastErrorMessage: String?,
    val retryCount: Int,
    val createdAt: Long,
    @ColumnInfo(defaultValue = "''") val owner: String = "",
    val startEventId: String? = null,
    val completed: Boolean? = null,
)

@Dao
interface ProfileDao {
    @Query("SELECT * FROM cached_profiles ORDER BY updatedAt DESC")
    fun observeAll(): Flow<List<CachedProfileEntity>>

    @Query("SELECT * FROM cached_profiles ORDER BY updatedAt DESC")
    suspend fun listAll(): List<CachedProfileEntity>

    @Query("SELECT * FROM cached_profiles WHERE profileId = :profileId LIMIT 1")
    suspend fun getById(profileId: String): CachedProfileEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(profile: CachedProfileEntity)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(profiles: List<CachedProfileEntity>)

    @Query("DELETE FROM cached_profiles WHERE profileId NOT IN (:keepIds)")
    suspend fun pruneMissing(keepIds: List<String>)

    @Query("DELETE FROM cached_profiles")
    suspend fun clearAll()
}

@Dao
interface CourseDao {
    @Query("SELECT * FROM cached_courses WHERE profileId = :profileId ORDER BY status ASC, updatedAt DESC")
    fun observeByProfile(profileId: String): Flow<List<CachedCourseEntity>>

    @Query("SELECT * FROM cached_courses WHERE profileId = :profileId")
    suspend fun listByProfile(profileId: String): List<CachedCourseEntity>

    @Query("SELECT * FROM cached_courses WHERE courseRecordId = :courseRecordId LIMIT 1")
    suspend fun getByRecordId(courseRecordId: String): CachedCourseEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(courses: List<CachedCourseEntity>)

    @Query("UPDATE cached_courses SET status = 'invalidated', invalidatedReason = :reason, updatedAt = :updatedAt WHERE courseRecordId IN (:ids)")
    suspend fun markInvalidated(ids: List<String>, reason: String, updatedAt: String)

    @Query("DELETE FROM cached_courses WHERE profileId = :profileId AND status = 'active' AND courseRecordId NOT IN (:keepIds)")
    suspend fun pruneMissingActive(profileId: String, keepIds: List<String>)

    @Query("DELETE FROM cached_courses WHERE profileId = :profileId AND status = 'active'")
    suspend fun deleteAllActiveForProfile(profileId: String)

    @Query("SELECT courseRecordId FROM cached_courses WHERE profileId NOT IN (:keepIds)")
    suspend fun idsNotIn(keepIds: List<String>): List<String>

    @Query("DELETE FROM cached_courses WHERE profileId NOT IN (:keepIds)")
    suspend fun pruneProfiles(keepIds: List<String>)

    @Query("DELETE FROM cached_courses")
    suspend fun clearAll()
}

@Dao
interface MotionDao {
    @Query("SELECT clipId, hash FROM cached_motions")
    suspend fun listHashes(): List<MotionHashTuple>

    @Query("SELECT * FROM cached_motions WHERE clipId IN (:clipIds)")
    suspend fun getByIds(clipIds: List<String>): List<CachedMotionEntity>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(motions: List<CachedMotionEntity>)

    @Query("UPDATE cached_motions SET lastUsedAt = :ts WHERE clipId IN (:clipIds)")
    suspend fun touchUsed(clipIds: List<String>, ts: Long)

    @Query("DELETE FROM cached_motions WHERE clipId NOT IN (SELECT clipId FROM cached_motions ORDER BY lastUsedAt DESC LIMIT :keepMax)")
    suspend fun pruneLru(keepMax: Int = 80)
}

data class MotionHashTuple(val clipId: String, val hash: String)

@Dao
interface PendingSessionDao {
    @Query("UPDATE pending_sessions SET owner=:owner WHERE owner='' AND profileId IN (:ids)")
    suspend fun claimLegacy(owner: String, ids: List<String>)

    // 旧库里原本就是孤儿且无来源的行不得日后误认领。
    @Query("UPDATE pending_sessions SET owner='unassigned' WHERE owner=''")
    suspend fun quarantineLegacy()

    @Query("DELETE FROM pending_sessions WHERE profileId=:id AND owner=:owner")
    suspend fun deleteOwned(id: String, owner: String)

    @Query("DELETE FROM pending_sessions WHERE owner=:owner")
    suspend fun clearMine(owner: String)

    @Query("SELECT COUNT(*) FROM pending_sessions WHERE owner<>:owner OR (profileId<>:bound AND profileId NOT IN (SELECT profileId FROM cached_profiles) AND EXISTS (SELECT 1 FROM cached_profiles))")
    fun ownedOrphans(owner: String, bound: String): Flow<Int>

    @Query("DELETE FROM pending_sessions WHERE owner<>:owner OR (profileId<>:bound AND profileId NOT IN (SELECT profileId FROM cached_profiles) AND EXISTS (SELECT 1 FROM cached_profiles))")
    suspend fun clearOwnedOrphans(owner: String, bound: String)

    @Query("SELECT * FROM pending_sessions WHERE profileId = :profileId ORDER BY createdAt ASC")
    fun observeByProfile(profileId: String): Flow<List<PendingSessionEntity>>

    @Query("SELECT * FROM pending_sessions ORDER BY createdAt ASC")
    suspend fun listAll(): List<PendingSessionEntity>

    @Query("SELECT * FROM pending_sessions WHERE profileId = :profileId AND lastErrorCode = 'CLOCK_SKEW_FUTURE' LIMIT 1")
    fun observeClockSkewAlert(profileId: String): Flow<PendingSessionEntity?>

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun insertIgnore(item: PendingSessionEntity): Long

    @Query("UPDATE pending_sessions SET lastErrorCode = :code, lastErrorMessage = :msg, retryCount = retryCount + 1 WHERE idempotencyKey = :key")
    suspend fun recordError(key: String, code: String?, msg: String?)

    @Query("SELECT EXISTS(SELECT 1 FROM pending_sessions WHERE profileId = :profileId AND lastErrorCode = 'CONSENT_WITHDRAWN')")
    suspend fun hadWithdrawal(profileId: String): Boolean

    @Query("UPDATE pending_sessions SET lastErrorCode = NULL, lastErrorMessage = NULL WHERE profileId = :profileId AND lastErrorCode = 'CONSENT_WITHDRAWN'")
    suspend fun clearWithdrawalErrors(profileId: String)

    @Query("DELETE FROM pending_sessions WHERE idempotencyKey = :key")
    suspend fun deleteByKey(key: String)

    @Query("SELECT COUNT(*) FROM pending_sessions WHERE profileId = :profileId")
    suspend fun countFor(profileId: String): Int

    @Query("SELECT COUNT(*) FROM pending_sessions")
    fun observeCount(): Flow<Int>

    @Query("DELETE FROM pending_sessions WHERE profileId = :profileId")
    suspend fun deleteFor(profileId: String)

    /**
     * 别的档案没传的（以前绑的、以前登录的账号的）：不往现在的服务器送，问过才清。
     * 现在绑的那份、本机一份档案都没有（还没取回列表）的时候不算：免得把自己的当成别人的。
     */
    @Query("SELECT COUNT(*) FROM pending_sessions WHERE profileId <> :bound AND profileId NOT IN (SELECT profileId FROM cached_profiles) AND EXISTS (SELECT 1 FROM cached_profiles)")
    fun observeOrphans(bound: String): Flow<Int>

    @Query("DELETE FROM pending_sessions WHERE profileId <> :bound AND profileId NOT IN (SELECT profileId FROM cached_profiles) AND EXISTS (SELECT 1 FROM cached_profiles)")
    suspend fun deleteOrphans(bound: String)

    /** 除了别的档案的：本机有档案的那几份的，一份都没有的就是全部。 */
    @Query("DELETE FROM pending_sessions WHERE profileId IN (SELECT profileId FROM cached_profiles) OR NOT EXISTS (SELECT 1 FROM cached_profiles)")
    suspend fun deleteMine()

    @Query("DELETE FROM pending_sessions")
    suspend fun clearAll()
}

@Database(
    entities = [
        CachedProfileEntity::class,
        CachedCourseEntity::class,
        CachedMotionEntity::class,
        PendingSessionEntity::class, DayCache::class, DayHold::class, StartTicket::class, PendingDay::class,
    ],
    version = 4,
    exportSchema = true,
)
abstract class YangXiaDatabase : RoomDatabase() {
    abstract fun dayDao(): DayDao
    abstract fun profileDao(): ProfileDao
    abstract fun courseDao(): CourseDao
    abstract fun motionDao(): MotionDao
    abstract fun pendingSessionDao(): PendingSessionDao

    companion object {
        @Volatile
        private var instance: YangXiaDatabase? = null

        const val NAME = "yangxia_mobile_cache.db"

        /**
         * 1 → 2（阶段 9）：课程缓存加"第几部分 / 一共几部分"两列，档案缓存加培训期第几遍。写真的迁移：没传上的练习记录（pending_sessions）一条不能丢，
         * 版本号往上走不能落到下面的"清表重建"。
         */
        val MIGRATION_1_2 = object : Migration(1, 2) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL("ALTER TABLE `cached_courses` ADD COLUMN `part` INTEGER NOT NULL DEFAULT 1")
                db.execSQL("ALTER TABLE `cached_courses` ADD COLUMN `parts` INTEGER NOT NULL DEFAULT 1")
                db.execSQL("ALTER TABLE `cached_profiles` ADD COLUMN `trainingSegment` INTEGER")
                db.execSQL("ALTER TABLE `cached_profiles` ADD COLUMN `trainingWeek` INTEGER")
                db.execSQL("ALTER TABLE `cached_profiles` ADD COLUMN `trainingAttempt` INTEGER")
                db.execSQL("ALTER TABLE `cached_profiles` ADD COLUMN `trainingAfterMax` INTEGER NOT NULL DEFAULT 0")
            }
        }

        /** 打开（测试用别的文件名）。清表重建只留给降级和没有迁移的版本，往上走的版本都要有迁移。 */
        fun build(context: Context, name: String = NAME): YangXiaDatabase =
            Room.databaseBuilder(context.applicationContext, YangXiaDatabase::class.java, name)
                .addMigrations(MIGRATION_1_2, MIGRATION_2_3, MIGRATION_3_4)
                .fallbackToDestructiveMigrationOnDowngrade(dropAllTables = true)
                .build()

        fun getInstance(context: Context): YangXiaDatabase =
            instance ?: synchronized(this) {
                instance ?: build(context).also { instance = it }
            }
    }
}
