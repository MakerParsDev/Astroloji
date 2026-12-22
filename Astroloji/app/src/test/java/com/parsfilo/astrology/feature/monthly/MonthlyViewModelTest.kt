package com.parsfilo.astrology.feature.monthly

import androidx.lifecycle.SavedStateHandle
import com.google.common.truth.Truth.assertThat
import com.parsfilo.astrology.MainDispatcherRule
import com.parsfilo.astrology.core.ads.AdEligibilityChecker
import com.parsfilo.astrology.core.data.preferences.UserPreferencesRepository
import com.parsfilo.astrology.core.data.repository.AnalyticsEvents
import com.parsfilo.astrology.core.data.repository.AnalyticsRepository
import com.parsfilo.astrology.core.data.repository.ContentRepository
import com.parsfilo.astrology.core.data.repository.RemoteConfigRepository
import com.parsfilo.astrology.core.domain.model.MonthlyHoroscope
import com.parsfilo.astrology.core.domain.model.RemoteFlags
import com.parsfilo.astrology.core.domain.model.UserPreferences
import com.parsfilo.astrology.core.util.AppException
import com.parsfilo.astrology.core.util.AppResult
import com.parsfilo.astrology.core.util.TimeUtils
import io.mockk.coEvery
import io.mockk.coJustRun
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class MonthlyViewModelTest {
    @get:Rule
    val mainDispatcherRule = MainDispatcherRule()

    private val contentRepository = mockk<ContentRepository>()
    private val preferencesRepository = mockk<UserPreferencesRepository>()
    private val analyticsRepository = mockk<AnalyticsRepository>()
    private val remoteConfigRepository = mockk<RemoteConfigRepository>()
    private val adEligibilityChecker = mockk<AdEligibilityChecker>()

    @Test
    fun `uses sign argument and prefs language for monthly content and analytics`() =
        runTest {
            val monthly = monthly(sign = "leo", language = "en")
            coEvery { preferencesRepository.current() } returns
                UserPreferences(selectedSign = "aries", language = "en")
            coEvery { remoteConfigRepository.fetchFlags() } returns RemoteFlags(showBannerAds = true)
            coEvery { adEligibilityChecker.canShowBannerAds() } returns true
            coJustRun { analyticsRepository.track(any(), any()) }
            coEvery { contentRepository.getMonthly(any(), any(), any(), any()) } returns
                AppResult.Success(monthly)

            val viewModel = createViewModel(SavedStateHandle(mapOf("sign" to "leo")))
            advanceUntilIdle()

            assertThat(viewModel.state.value.monthly).isEqualTo(monthly)
            assertThat(viewModel.state.value.showBannerAd).isTrue()
            assertThat(viewModel.state.value.isLoading).isFalse()
            assertThat(viewModel.state.value.error).isNull()
            coVerify(exactly = 1) {
                contentRepository.getMonthly("leo", "en", TimeUtils.monthIdentifier(), false)
            }
            coVerify(exactly = 1) {
                analyticsRepository.track(
                    AnalyticsEvents.MONTHLY_VIEWED,
                    mapOf("sign" to "leo"),
                )
            }
        }

    @Test
    fun `falls back to selected preference sign when saved state has no sign`() =
        runTest {
            val monthly = monthly(sign = "pisces", language = "tr")
            coEvery { preferencesRepository.current() } returns
                UserPreferences(selectedSign = "pisces", language = "tr")
            coEvery { remoteConfigRepository.fetchFlags() } returns RemoteFlags(showBannerAds = false)
            coEvery { adEligibilityChecker.canShowBannerAds() } returns true
            coJustRun { analyticsRepository.track(any(), any()) }
            coEvery { contentRepository.getMonthly(any(), any(), any(), any()) } returns
                AppResult.Success(monthly)

            val viewModel = createViewModel(SavedStateHandle())
            advanceUntilIdle()

            assertThat(viewModel.state.value.monthly).isEqualTo(monthly)
            assertThat(viewModel.state.value.showBannerAd).isFalse()
            coVerify(exactly = 1) {
                contentRepository.getMonthly("pisces", "tr", TimeUtils.monthIdentifier(), false)
            }
            coVerify(exactly = 1) {
                analyticsRepository.track(
                    AnalyticsEvents.MONTHLY_VIEWED,
                    mapOf("sign" to "pisces"),
                )
            }
        }

    @Test
    fun `shows banner only when remote flag and eligibility both allow it`() =
        runTest {
            coEvery { preferencesRepository.current() } returns
                UserPreferences(selectedSign = "aries", language = "tr")
            coJustRun { analyticsRepository.track(any(), any()) }
            coEvery { contentRepository.getMonthly(any(), any(), any(), any()) } returns
                AppResult.Success(monthly(sign = "aries", language = "tr"))

            val cases =
                listOf(
                    Triple(true, true, true),
                    Triple(false, true, false),
                    Triple(true, false, false),
                    Triple(false, false, false),
                )

            for (case in cases) {
                coEvery { remoteConfigRepository.fetchFlags() } returns
                    RemoteFlags(showBannerAds = case.first)
                coEvery { adEligibilityChecker.canShowBannerAds() } returns case.second

                val viewModel = createViewModel(SavedStateHandle(mapOf("sign" to "aries")))
                advanceUntilIdle()

                assertThat(viewModel.state.value.showBannerAd).isEqualTo(case.third)
            }
        }

    @Test
    fun `initial load reports loading until content arrives`() =
        runTest {
            val release = CompletableDeferred<Unit>()
            val monthly = monthly(sign = "aries", language = "tr")
            coEvery { preferencesRepository.current() } returns
                UserPreferences(selectedSign = "aries", language = "tr")
            coEvery { remoteConfigRepository.fetchFlags() } returns RemoteFlags(showBannerAds = false)
            coEvery { adEligibilityChecker.canShowBannerAds() } returns false
            coJustRun { analyticsRepository.track(any(), any()) }
            coEvery { contentRepository.getMonthly(any(), any(), any(), any()) } coAnswers {
                release.await()
                AppResult.Success(monthly)
            }

            val viewModel = createViewModel(SavedStateHandle(mapOf("sign" to "aries")))
            runCurrent()

            assertThat(viewModel.state.value.isLoading).isTrue()
            assertThat(viewModel.state.value.isRefreshing).isFalse()
            assertThat(viewModel.state.value.monthly).isNull()

            release.complete(Unit)
            advanceUntilIdle()

            assertThat(viewModel.state.value.isLoading).isFalse()
            assertThat(viewModel.state.value.monthly).isEqualTo(monthly)
        }

    @Test
    fun `refresh keeps existing monthly visible while refreshing`() =
        runTest {
            val initial = monthly(sign = "aries", language = "tr")
            val refreshed = initial.copy(month = "2026-08", summary = "Yeni aylik ozet")
            val release = CompletableDeferred<Unit>()
            var calls = 0
            coEvery { preferencesRepository.current() } returns
                UserPreferences(selectedSign = "aries", language = "tr")
            coEvery { remoteConfigRepository.fetchFlags() } returns RemoteFlags(showBannerAds = false)
            coEvery { adEligibilityChecker.canShowBannerAds() } returns false
            coJustRun { analyticsRepository.track(any(), any()) }
            coEvery { contentRepository.getMonthly(any(), any(), any(), any()) } coAnswers {
                calls += 1
                if (calls == 1) {
                    AppResult.Success(initial)
                } else {
                    release.await()
                    AppResult.Success(refreshed)
                }
            }

            val viewModel = createViewModel(SavedStateHandle(mapOf("sign" to "aries")))
            advanceUntilIdle()
            viewModel.onEvent(MonthlyUiEvent.Refresh)
            runCurrent()

            assertThat(viewModel.state.value.isLoading).isFalse()
            assertThat(viewModel.state.value.isRefreshing).isTrue()
            assertThat(viewModel.state.value.monthly).isEqualTo(initial)

            release.complete(Unit)
            advanceUntilIdle()

            assertThat(viewModel.state.value.isLoading).isFalse()
            assertThat(viewModel.state.value.isRefreshing).isFalse()
            assertThat(viewModel.state.value.monthly).isEqualTo(refreshed)
            coVerify(exactly = 1) {
                contentRepository.getMonthly("aries", "tr", TimeUtils.monthIdentifier(), true)
            }
        }

    @Test
    fun `error surfaces message while preserving existing monthly data`() =
        runTest {
            val initial = monthly(sign = "aries", language = "tr")
            var calls = 0
            coEvery { preferencesRepository.current() } returns
                UserPreferences(selectedSign = "aries", language = "tr")
            coEvery { remoteConfigRepository.fetchFlags() } returns RemoteFlags(showBannerAds = false)
            coEvery { adEligibilityChecker.canShowBannerAds() } returns false
            coJustRun { analyticsRepository.track(any(), any()) }
            coEvery { contentRepository.getMonthly(any(), any(), any(), any()) } coAnswers {
                calls += 1
                if (calls == 1) {
                    AppResult.Success(initial)
                } else {
                    AppResult.Error(AppException.NetworkException("Baglanti hatasi"))
                }
            }

            val viewModel = createViewModel(SavedStateHandle(mapOf("sign" to "aries")))
            advanceUntilIdle()
            viewModel.onEvent(MonthlyUiEvent.Refresh)
            advanceUntilIdle()

            assertThat(viewModel.state.value.monthly).isEqualTo(initial)
            assertThat(viewModel.state.value.error).isEqualTo("Baglanti hatasi")
            assertThat(viewModel.state.value.isLoading).isFalse()
            assertThat(viewModel.state.value.isRefreshing).isFalse()
        }

    @Test
    fun `loading result leaves state unchanged`() =
        runTest {
            coEvery { preferencesRepository.current() } returns
                UserPreferences(selectedSign = "aries", language = "tr")
            coEvery { remoteConfigRepository.fetchFlags() } returns RemoteFlags(showBannerAds = true)
            coEvery { adEligibilityChecker.canShowBannerAds() } returns true
            coJustRun { analyticsRepository.track(any(), any()) }
            coEvery { contentRepository.getMonthly(any(), any(), any(), any()) } returns
                AppResult.Loading

            val viewModel = createViewModel(SavedStateHandle(mapOf("sign" to "aries")))
            advanceUntilIdle()

            assertThat(viewModel.state.value).isEqualTo(MonthlyUiState())
            coVerify(exactly = 1) {
                analyticsRepository.track(
                    AnalyticsEvents.MONTHLY_VIEWED,
                    mapOf("sign" to "aries"),
                )
            }
        }

    @Test
    fun `loading result on refresh keeps existing monthly data`() =
        runTest {
            val initial = monthly(sign = "aries", language = "tr")
            var calls = 0
            coEvery { preferencesRepository.current() } returns
                UserPreferences(selectedSign = "aries", language = "tr")
            coEvery { remoteConfigRepository.fetchFlags() } returns RemoteFlags(showBannerAds = false)
            coEvery { adEligibilityChecker.canShowBannerAds() } returns false
            coJustRun { analyticsRepository.track(any(), any()) }
            coEvery { contentRepository.getMonthly(any(), any(), any(), any()) } coAnswers {
                calls += 1
                if (calls == 1) AppResult.Success(initial) else AppResult.Loading
            }

            val viewModel = createViewModel(SavedStateHandle(mapOf("sign" to "aries")))
            advanceUntilIdle()
            viewModel.onEvent(MonthlyUiEvent.Refresh)
            advanceUntilIdle()

            assertThat(viewModel.state.value.monthly).isEqualTo(initial)
            assertThat(viewModel.state.value.error).isNull()
            assertThat(viewModel.state.value.isLoading).isFalse()
            assertThat(viewModel.state.value.isRefreshing).isTrue()
        }

    @Test
    fun `tracks monthly viewed on every load`() =
        runTest {
            coEvery { preferencesRepository.current() } returns
                UserPreferences(selectedSign = "aries", language = "tr")
            coEvery { remoteConfigRepository.fetchFlags() } returns RemoteFlags(showBannerAds = false)
            coEvery { adEligibilityChecker.canShowBannerAds() } returns false
            coJustRun { analyticsRepository.track(any(), any()) }
            coEvery { contentRepository.getMonthly(any(), any(), any(), any()) } returns
                AppResult.Success(monthly(sign = "aries", language = "tr"))

            val viewModel = createViewModel(SavedStateHandle(mapOf("sign" to "aries")))
            advanceUntilIdle()
            viewModel.onEvent(MonthlyUiEvent.Refresh)
            advanceUntilIdle()

            coVerify(exactly = 2) {
                analyticsRepository.track(
                    AnalyticsEvents.MONTHLY_VIEWED,
                    mapOf("sign" to "aries"),
                )
            }
        }

    private fun createViewModel(savedStateHandle: SavedStateHandle): MonthlyViewModel =
        MonthlyViewModel(
            savedStateHandle = savedStateHandle,
            contentRepository = contentRepository,
            preferencesRepository = preferencesRepository,
            analyticsRepository = analyticsRepository,
            remoteConfigRepository = remoteConfigRepository,
            adEligibilityChecker = adEligibilityChecker,
        )

    private fun monthly(
        sign: String,
        language: String,
    ): MonthlyHoroscope =
        MonthlyHoroscope(
            month = "2026-07",
            monthStart = "2026-07-01",
            monthEnd = "2026-07-31",
            sign = sign,
            language = language,
            summary = "Aylik ozet",
            love = "Ask",
            career = "Kariyer",
            money = "Para",
            bestDay = "Cuma",
            warning = "Dikkat",
        )
}
